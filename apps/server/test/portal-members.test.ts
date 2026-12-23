import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountStore,
  accountsDbPath,
} from "../src/workbench/account-store.js";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import { inspectWorkerBusy } from "../src/cli/web-worker-runtime.js";
import {
  attachPortalClient as attachClient,
  loginAndChangeInitialPassword,
  type PortalClient,
} from "./portal-client-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const servers: { server: WebSupervisor; dirs: string[] }[] = [];

afterEach(async () => {
  for (const item of servers.splice(0)) {
    await item.server.close();
    for (const dir of item.dirs) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function startPortalWithDataRoot(
  options: Partial<Parameters<typeof startWebSupervisor>[0]> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "sr-m-home-"));
  const dataRoot = await mkdtemp(join(tmpdir(), "sr-m-data-"));
  await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
  const configPath = join(home, ".sciretriever", "config.toml");
  const initialConfig = [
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
  ].join("\n");
  await writeFile(configPath, initialConfig, { mode: 0o600 });
  const server = await startWebSupervisor({
    home,
    port: 0,
    access: workbenchTestAccess,
    workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
    ...options,
  });
  servers.push({ server, dirs: [home, dataRoot] });
  const origin = new URL(
    server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
  ).origin;
  return { home, dataRoot, configPath, server, origin };
}

function openSse(
  origin: string,
  cookie: string,
  clientId: string,
): Promise<{
  readonly ended: Promise<void>;
  close(): void;
}> {
  return new Promise((done, fail) => {
    let resolveEnded!: () => void;
    const ended = new Promise<void>((r) => {
      resolveEnded = r;
    });
    const req = httpRequest(
      `${origin}/api/events?client_id=${clientId}`,
      { headers: { Cookie: cookie } },
      (res) => {
        if (res.statusCode !== 200) {
          fail(new Error(`SSE failed with ${res.statusCode}`));
          return;
        }
        res.once("data", () => {
          done({
            ended,
            close: () => {
              req.destroy();
              res.destroy();
            },
          });
        });
        res.on("end", resolveEnded);
        res.on("close", resolveEnded);
      },
    );
    req.on("error", () => {
      resolveEnded();
    });
    req.end();
  });
}

async function createMember(
  admin: PortalClient,
  username: string,
  initialPassword: string,
  role: "member" | "admin" = "member",
) {
  const res = await admin.call("/api/accounts", {
    username,
    display_name: `User ${username}`,
    role,
    initial_password: initialPassword,
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    account: {
      id: string;
      username: string;
      role: string;
      status: string;
      must_change_password: boolean;
      library: { open: boolean; busy: boolean; failed: boolean };
    };
  };
  return body.account;
}

async function listAccounts(admin: PortalClient) {
  const res = await admin.call("/api/accounts");
  expect(res.status).toBe(200);
  return (
    (await res.json()) as {
      accounts: {
        id: string;
        username: string;
        role: string;
        status: string;
        library: { open: boolean; busy: boolean; failed: boolean };
      }[];
    }
  ).accounts;
}

describe("Portal 01b: member libraries, isolation, on-demand start, idle close, capacity cap, and account management", () => {
  it("isolates member libraries from each other and admin, enforces admin-only config writes, coalesces concurrent first requests, keeps system config untouched, and enforces account management", async () => {
    const diagnostics: {
      code: string;
      account_id?: string;
      generation: number;
    }[] = [];
    const { dataRoot, configPath, origin } = await startPortalWithDataRoot({
      onDiagnostic: (d) => diagnostics.push(d),
    });
    const configHashBefore = createHash("sha256")
      .update(await readFile(configPath))
      .digest("hex");

    const adminAuth = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminAuth);

    // 1. Configuration read includes [accounts] data_root.
    const cfgRead = await admin.call("/api/configuration/read");
    expect(cfgRead.status).toBe(200);
    const cfgBody = (await cfgRead.json()) as {
      snapshot: { configuration: { accounts: { data_root: string | null } } };
    };
    expect(cfgBody.snapshot.configuration.accounts.data_root).toBe(dataRoot);

    // 2. Create members A and B: directory is 0700 and library is not started yet.
    const alice = await createMember(admin, "alice", "alice-init-pass-1");
    const bob = await createMember(admin, "bob", "bob-init-pass-1");
    expect(alice.must_change_password).toBe(true);
    expect(alice.library.open).toBe(false);
    const aliceDir = join(dataRoot, alice.id);
    if (process.platform !== "win32") {
      expect((await stat(aliceDir)).mode & 0o777).toBe(0o700);
    }

    // 3. Alice logs in, changes initial password, and fires 2 concurrent first requests:
    //    only one library worker starts and both requests succeed.
    const aliceAuth = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-pass-1",
      "alice-new-strong-1",
    );
    const [firstA, secondA] = await Promise.all([
      fetch(origin, { headers: { Cookie: aliceAuth } }),
      fetch(origin, { headers: { Cookie: aliceAuth } }),
    ]);
    expect(firstA.status).toBe(200);
    expect(secondA.status).toBe(200);
    // Verify Alice's library was initialized with a fresh catalog inside <dataRoot>/<alice.id>/.sciretriever/.
    const aliceCatalogStat = await stat(
      join(aliceDir, ".sciretriever", "catalog.sqlite"),
    );
    expect(aliceCatalogStat.isFile()).toBe(true);
    // Concurrent first requests launched only generation 1 (never exited/restarted).
    expect(
      diagnostics.filter(
        (d) => d.account_id === alice.id && d.code === "web-worker-exit",
      ),
    ).toHaveLength(0);

    // 4. Alice imports one paper into her own library; Alice sees it, Bob and Admin do not.
    const aliceClient = await attachClient(origin, aliceAuth);
    const imported = await aliceClient.call("/api/import", {
      format: "csl-json",
      content: JSON.stringify([
        {
          id: "alice-paper-1",
          type: "article-journal",
          title: "Alice Private Quantum Material Study",
          DOI: "10.5555/alice-private-001",
          issued: { "date-parts": [[2026]] },
        },
      ]),
    });
    expect(imported.status).toBe(200);

    const search = async (c: PortalClient) => {
      const res = await c.call(
        "/api/v1/query/search",
        {
          protocol_version: 1,
          request: {
            query: { collection_scope: "all", text: "Quantum Material" },
          },
        },
        { "X-Sciretriever-Protocol-Version": "1" },
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        page: { items: { literature: { literature_id: string } }[] };
      };
    };
    expect((await search(aliceClient)).page.items).toHaveLength(1);

    const bobAuth = await loginAndChangeInitialPassword(
      origin,
      "bob",
      "bob-init-pass-1",
      "bob-new-strong-1",
    );
    const bobClient = await attachClient(origin, bobAuth);
    expect((await search(bobClient)).page.items).toHaveLength(0);
    expect((await search(admin)).page.items).toHaveLength(0);

    // 5. Member configuration reads work; configuration writes and /api/accounts return 403 admin-only.
    expect((await aliceClient.call("/api/configuration/read")).status).toBe(
      200,
    );
    const memberPublish = await aliceClient.call(
      "/api/configuration/publish-json",
      { configuration: {}, baseline: "missing", sections: ["paths"] },
    );
    expect(memberPublish.status).toBe(403);
    expect(await memberPublish.json()).toEqual({ code: "admin-only" });

    const memberCred = await aliceClient.call("/api/configuration/credential", {
      edit: {},
      baseline: "missing",
    });
    expect(memberCred.status).toBe(403);
    expect(await memberCred.json()).toEqual({ code: "admin-only" });

    const memberAccounts = await aliceClient.call("/api/accounts");
    expect(memberAccounts.status).toBe(403);
    expect(await memberAccounts.json()).toEqual({ code: "admin-only" });

    // 6. System config.toml bytes are completely unchanged after member libraries booted and ran.
    const configHashAfter = createHash("sha256")
      .update(await readFile(configPath))
      .digest("hex");
    expect(configHashAfter).toBe(configHashBefore);

    // 7. Reset Bob's password: Bob's active session is revoked and new login requires password change.
    const resetRes = await admin.call(
      `/api/accounts/${bob.id}/reset-password`,
      {
        new_password: "bob-reset-temp-pass",
      },
    );
    expect(resetRes.status).toBe(200);
    expect((await bobClient.call("/api/view")).status).toBe(401);
    const bobResetAuth = await portalLogin(
      origin,
      "bob",
      "bob-reset-temp-pass",
    );
    // The workbench page goes to the change step; API calls get the code.
    const bobPage = await fetch(origin, {
      headers: { Cookie: bobResetAuth },
      redirect: "manual",
    });
    expect(bobPage.status).toBe(303);
    expect(bobPage.headers.get("location")).toBe("/auth?next=%2F");
    const bobBlocked = await fetch(`${origin}/api/view`, {
      headers: { Cookie: bobResetAuth },
    });
    expect(bobBlocked.status).toBe(403);
    expect(await bobBlocked.json()).toEqual({
      code: "password-change-required",
    });

    // 8. Disable Alice while her library is busy (open SSE): session revoked, SSE ends, library closes.
    const aliceSse = await openSse(
      origin,
      aliceClient.cookie,
      aliceClient.grant.client_id,
    );
    const disableAlice = await admin.call(
      `/api/accounts/${alice.id}/disable`,
      {},
    );
    expect(disableAlice.status).toBe(200);
    await aliceSse.ended;
    expect((await aliceClient.call("/api/view")).status).toBe(401);
    const accountsAfterDisable = await listAccounts(admin);
    expect(accountsAfterDisable.find((a) => a.id === alice.id)).toMatchObject({
      status: "disabled",
      library: { open: false, busy: false, failed: false },
    });

    // 9. Admin cannot disable self (only active admin).
    const selfDisable = await admin.call(
      `/api/accounts/${accountsAfterDisable.find((a) => a.username === "admin")!.id}/disable`,
      {},
    );
    expect(selfDisable.status).toBe(409);
    expect(await selfDisable.json()).toEqual({ code: "cannot-disable-self" });

    // 10. Create member on a portal whose data_root mount is NFS -> rejected with accounts-data-root-unsupported.
    const nfsPortal = await startPortalWithDataRoot({
      readMountInfo: async () =>
        `31 1 259:6 / / rw - nfs4 10.0.0.2:/exports rw\n`,
    });
    const nfsAdminAuth = await portalLogin(
      nfsPortal.origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const nfsAdmin = await attachClient(nfsPortal.origin, nfsAdminAuth);
    const rejectedCreate = await nfsAdmin.call("/api/accounts", {
      username: "charlie",
      display_name: "Charlie",
      role: "member",
      initial_password: "charlie-init-pass-1",
    });
    expect(rejectedCreate.status).toBe(400);
    expect(await rejectedCreate.json()).toEqual({
      code: "accounts-data-root-unsupported",
    });
  }, 60_000);

  it("enforces idle shutdown (skipping busy libraries), LRU eviction at capacity cap, 503 library-capacity when all busy, and stale-config recycle on admin publish", async () => {
    const { origin, server } = await startPortalWithDataRoot({
      maxOpenLibraries: 2,
      idleTimeoutMs: 700,
      idleCheckIntervalMs: 120,
    });
    const adminAuth = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminAuth);

    const u1 = await createMember(admin, "user1", "user1-init-pass");
    const u2 = await createMember(admin, "user2", "user2-init-pass");
    const u3 = await createMember(admin, "user3", "user3-init-pass");

    const auth1 = await loginAndChangeInitialPassword(
      origin,
      "user1",
      "user1-init-pass",
      "user1-strong-pass",
    );
    const auth2 = await loginAndChangeInitialPassword(
      origin,
      "user2",
      "user2-init-pass",
      "user2-strong-pass",
    );
    const auth3 = await loginAndChangeInitialPassword(
      origin,
      "user3",
      "user3-init-pass",
      "user3-strong-pass",
    );

    // Open u1 and u2, and keep both busy via SSE streams.
    const c1 = await attachClient(origin, auth1);
    const sse1 = await openSse(origin, c1.cookie, c1.grant.client_id);
    const c2 = await attachClient(origin, auth2);
    const sse2 = await openSse(origin, c2.cookie, c2.grant.client_id);

    // 1. Busy libraries do not close even past idleTimeoutMs.
    await new Promise((r) => setTimeout(r, 950));
    const midAccounts = await listAccounts(admin);
    expect(midAccounts.find((a) => a.id === u1.id)?.library).toMatchObject({
      open: true,
      busy: true,
    });
    expect(midAccounts.find((a) => a.id === u2.id)?.library).toMatchObject({
      open: true,
      busy: true,
    });

    // 2. Cap is 2 and both u1 & u2 are busy -> u3 gets 503 library-capacity + Retry-After: 60.
    const capRes = await fetch(`${origin}/api/view`, {
      headers: { Cookie: auth3 },
    });
    expect(capRes.status).toBe(503);
    expect(capRes.headers.get("retry-after")).toBe("60");
    expect(await capRes.json()).toMatchObject({ code: "library-capacity" });

    // 3. Release u1's SSE and leave an abandoned collecting batch on u1: u1 must still
    //    report idle and be evicted by u3 while u2 stays open.
    sse1.close();
    const proto = { "X-Sciretriever-Protocol-Version": "1" };
    const colReq = {
      protocol_version: 1,
      request: { format: "file", source: null, scope: "abandoned" },
    };
    const colRes = await c1.call("/api/v1/intake/batches", colReq, proto);
    expect(colRes.status).toBe(200);
    const abandonedId = (
      (await colRes.json()) as { result: { batch: { batch_id: string } } }
    ).result.batch.batch_id;
    await expect
      .poll(
        async () =>
          (await listAccounts(admin)).find((a) => a.id === u1.id)?.library.busy,
        {
          timeout: 20_000,
        },
      )
      .toBe(false);
    // Touch u2 so u1 is strictly older.
    expect((await c2.call("/api/view")).status).toBe(200);
    const c3 = await attachClient(origin, auth3);
    const sse3 = await openSse(origin, c3.cookie, c3.grant.client_id);
    const afterEvict = await listAccounts(admin);
    expect(afterEvict.find((a) => a.id === u1.id)?.library.open).toBe(false);
    expect(afterEvict.find((a) => a.id === u2.id)?.library.open).toBe(true);
    expect(afterEvict.find((a) => a.id === u3.id)?.library.open).toBe(true);

    // 4. Admin applies a configuration handoff while u2 & u3 are open:
    //    u2 & u3 become stale; once idle (SSE closed), they shut down automatically while admin stays open.
    const sourcesRes = await admin.call("/api/configuration/sources");
    const sourcesBody = (await sourcesRes.json()) as {
      result: { binding_revision: string; runtime: { runtime_id: string } };
    };
    const applyRes = await admin.call("/api/configuration/apply", {
      request_id: randomUUID(),
      runtime_id: sourcesBody.result.runtime.runtime_id,
      target_binding_revision: sourcesBody.result.binding_revision,
    });
    expect(applyRes.status).toBe(202);
    await expect
      .poll(() => server.ready.generation, { timeout: 20_000 })
      .toBe(2);

    sse2.close();
    sse3.close();
    const admin2 = await attachClient(origin, adminAuth);
    await expect
      .poll(
        async () => {
          const all = await listAccounts(admin2);
          return {
            adminOpen: all.find((a) => a.username === "admin")?.library.open,
            u2Open: all.find((a) => a.id === u2.id)?.library.open,
            u3Open: all.find((a) => a.id === u3.id)?.library.open,
          };
        },
        { timeout: 20_000 },
      )
      .toEqual({ adminOpen: true, u2Open: false, u3Open: false });
    // Reopening u1 after eviction still preserves the abandoned collecting batch.
    const c1Again = await attachClient(origin, auth1);
    const colList = await c1Again.call(
      "/api/v1/intake/batches/list",
      { protocol_version: 1, request: { states: ["collecting"] } },
      proto,
    );
    expect(colList.status).toBe(200);
    const colItems = (
      (await colList.json()) as { result: { items: unknown[] } }
    ).result.items;
    expect(colItems).toContainEqual(
      expect.objectContaining({ batch_id: abandonedId, state: "collecting" }),
    );
  }, 60_000);

  it("keeps two attached portal clients independent when one disconnects", async () => {
    const { origin } = await startPortalWithDataRoot();
    const adminAuth = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const first = await attachClient(origin, adminAuth);
    const second = await attachClient(origin, adminAuth);

    expect(first.grant.client_id).not.toBe(second.grant.client_id);
    expect(first.grant.csrf).not.toBe(second.grant.csrf);
    expect((await first.call("/api/view")).status).toBe(200);
    expect((await second.call("/api/view")).status).toBe(200);

    const disconnected = await first.call("/api/clients/disconnect", {});
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toEqual({ disconnected: true });

    expect((await first.call("/api/view")).status).toBe(401);
    expect((await second.call("/api/view")).status).toBe(200);
    const created = await createMember(second, "still-ok", "still-ok-pass-1");
    expect(created.username).toBe("still-ok");
  }, 60_000);

  it("retries transient busy-probe failures, stays busy when unknown, and flags active transfers", async () => {
    const stub = (hasActiveWork: () => Promise<boolean>, activeWrites = 0) =>
      ({
        application: { importSessions: { hasActiveWork } },
        transportBusy: () => ({
          activeWrites,
          activeReads: 0,
          webSockets: 0,
          sseStreams: 0,
        }),
      }) as unknown as Parameters<typeof inspectWorkerBusy>[0];
    let tries = 0;
    const flaky = () =>
      ++tries === 1 ? Promise.reject(new Error("e")) : Promise.resolve(false);
    expect(await inspectWorkerBusy(stub(flaky))).toEqual({
      busy: false,
      reasons: [],
    });
    expect(tries).toBe(2);
    const fail = () => Promise.reject(new Error("io"));
    expect(await inspectWorkerBusy(stub(fail))).toEqual({
      busy: true,
      reasons: ["imports-unknown"],
    });
    expect(await inspectWorkerBusy(stub(async () => true))).toEqual({
      busy: true,
      reasons: ["imports"],
    });
    expect(await inspectWorkerBusy(stub(async () => false, 1))).toEqual({
      busy: true,
      reasons: ["http-writes"],
    });
  });

  it("supports profile edits, role promotion/demotion guards, and disabled account deletion", async () => {
    const { home, dataRoot, server, origin } = await startPortalWithDataRoot();
    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);
    const check = async <T = Record<string, unknown>>(
      c: PortalClient,
      path: string,
      body: unknown,
      status: number,
      match?: Record<string, unknown>,
    ): Promise<T> => {
      const r = await c.call(path, body);
      expect(r.status).toBe(status);
      const data = (await r.json()) as T;
      if (match) expect(data).toMatchObject(match);
      return data;
    };
    const probeKey = (key: string) =>
      fetch(`${origin}/api/v1/intake/account`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "X-Sciretriever-Protocol-Version": "1",
        },
        body: '{"protocol_version":1,"request":{}}',
      });

    const aliceId = (await createMember(admin, "alice", "alice-init-pass-1"))
      .id;
    const bobId = (await createMember(admin, "bob", "bob-init-pass-1")).id;
    const aliceCookie = await loginAndChangeInitialPassword(
      origin,
      "alice",
      "alice-init-pass-1",
      "alice-new-pass-2",
    );
    let alice = await attachClient(origin, aliceCookie);
    const { key: aliceKey } = await check<{ key: string }>(
      alice,
      "/api/account/keys",
      { name: "agent-a" },
      201,
    );

    // 1. Profile edits: admin rename, duplicate 409, self display_name, member username 403, key valid.
    const aPath = `/api/accounts/${aliceId}`,
      bPath = `/api/accounts/${bobId}`;
    await check(
      admin,
      `${aPath}/profile`,
      { username: "alice2", display_name: "Alice Two" },
      200,
      {
        account: { id: aliceId, username: "alice2", display_name: "Alice Two" },
      },
    );
    await check(admin, `${bPath}/profile`, { username: "ALICE2" }, 409, {
      code: "username-taken",
    });
    await check(
      alice,
      "/api/account/profile",
      { display_name: "Alice Self" },
      200,
      {
        account: {
          id: aliceId,
          username: "alice2",
          display_name: "Alice Self",
        },
      },
    );
    await check(alice, "/api/account/profile", { username: "hack" }, 403);
    await check(alice, `${aPath}/profile`, { username: "hack" }, 403);
    expect((await probeKey(aliceKey)).status).toBe(200);

    // 2. Role changes: promote alice (restarts library -> admin routes work), self-demote 409, demote back.
    await check(admin, `${aPath}/role`, { role: "admin" }, 200, {
      account: { id: aliceId, role: "admin" },
      library_restarted: true,
    });
    alice = await attachClient(origin, aliceCookie);
    await check(alice, "/api/accounts", undefined, 200);
    await check(
      admin,
      `/api/accounts/${server.accountId}/role`,
      { role: "member" },
      409,
      { code: "cannot-demote-self" },
    );
    await check(admin, `${aPath}/role`, { role: "member" }, 200);

    // 3. Delete guards & execution (with quota override + agent key), preserving library_home & audit.
    await check(admin, `${aPath}/quota`, { agents: 1000 }, 200);
    await check(admin, `${aPath}/delete`, { confirm_username: "alice2" }, 409, {
      code: "account-not-disabled",
    });
    await check(admin, `${aPath}/disable`, {}, 200);
    await check(admin, `${aPath}/delete`, { confirm_username: "wrong" }, 400, {
      code: "confirm-username-mismatch",
    });
    const del = await check<{ library_home: string }>(
      admin,
      `${aPath}/delete`,
      { confirm_username: "ALICE2" },
      200,
      {
        deleted: true,
        id: aliceId,
        username: "alice2",
        library_home: join(dataRoot, aliceId),
      },
    );
    expect((await stat(del.library_home)).isDirectory()).toBe(true);
    const list = await check<{ accounts: { id: string }[] }>(
      admin,
      "/api/accounts",
      undefined,
      200,
    );
    expect(list.accounts.map((a) => a.id)).not.toContain(aliceId);
    const deadLogin = await fetch(`${origin}/auth/login`, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Workbench-Init": "1",
        "Content-Type": "application/json",
      },
      body: '{"username":"alice2","password":"alice-new-pass-2"}',
    });
    expect(deadLogin.status).toBe(401);
    expect((await probeKey(aliceKey)).status).toBe(401);
    const reused = await createMember(admin, "alice2", "alice-reborn-1");
    expect(reused.id).not.toBe(aliceId);
    expect((await stat(join(dataRoot, reused.id))).isDirectory()).toBe(true);

    // 4. Verify last-admin-required directly on AccountStore & preserved audit rows.
    await server.close();
    const store = await AccountStore.open(home, {
      initialKey: WORKBENCH_TEST_PASSWORD,
      keySource: "configured-password",
    });
    try {
      const r = store.setAccountRole({
        targetAccountId: server.accountId,
        actorAccountId: bobId,
        role: "member",
      });
      expect(r).toEqual({ ok: false, code: "last-admin-required" });
      const db = new DatabaseSync(accountsDbPath(home), { readOnly: true });
      const sql =
        "SELECT action FROM account_audit WHERE target_account_id = ?";
      const rows = db.prepare(sql).all(aliceId) as { action: string }[];
      db.close();
      expect(rows.map((x) => x.action)).toEqual(
        expect.arrayContaining([
          "account.update-profile",
          "account.change-role",
          "account.delete",
        ]),
      );
    } finally {
      store.close();
    }
  }, 60_000);
});
