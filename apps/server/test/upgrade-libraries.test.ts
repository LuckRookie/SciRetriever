import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.js";
import {
  handleWorkerStartupFailure,
  upgradeCatalogAdditions,
  type UpgradeLibrariesCheckReport,
  type UpgradeLibrariesReport,
} from "../src/cli/upgrade-libraries.js";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import {
  initializeCatalogSchema,
  inspectCatalogSchema,
} from "../src/storage/sqlite/catalog-schema.js";
import {
  ARCHIVE_ISSUES_ADDITION,
  CATALOG_ADDITIONS,
  JOB_SOURCE_STATISTICS_ADDITION,
} from "../src/storage/sqlite/schema.js";
import { acquireCatalogWriteLock } from "../src/storage/write-admission.js";
import { AccountStore } from "../src/workbench/account-store.js";
import { initializeCatalogWithoutAddition } from "./catalog-schema-apply-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const tempHomes: string[] = [];
const servers: WebSupervisor[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const dir of tempHomes.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setupMultiAccountHome(
  members: readonly {
    readonly username: string;
    readonly disabled?: boolean;
    readonly missingAddition?: string;
    readonly uninitialized?: boolean;
  }[],
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-upgrade-libs-"));
  tempHomes.push(home);
  await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
  await writeFile(
    join(home, ".sciretriever", "config.toml"),
    '[execution]\nmax_concurrency=1\n[sources.acquisition]\nmode="custom"\nproviders=[]\n',
    { mode: 0o600 },
  );
  const adminCatalog = join(home, ".sciretriever", "catalog.sqlite");
  await initializeCatalogSchema(adminCatalog);

  const store = await AccountStore.open(home, {
    initialKey: WORKBENCH_TEST_PASSWORD,
    keySource: "configured-password",
  });
  const created: {
    readonly account_id: string;
    readonly username: string;
    readonly library_home: string;
    readonly catalog: string;
    readonly agentKey: string;
  }[] = [];
  let adminId: string;
  try {
    const admin = store.findAdminAccount()!;
    adminId = admin.account_id;
    for (const spec of members) {
      const accountId = randomUUID();
      const libraryHome = join(home, "members", accountId);
      await mkdir(join(libraryHome, ".sciretriever"), {
        recursive: true,
        mode: 0o700,
      });
      const added = await store.createAccount({
        accountId,
        username: spec.username,
        usernameKey: spec.username.toLowerCase(),
        displayName: `Private Display Name ${spec.username}`,
        role: "member",
        libraryHome,
        initialPassword: "member-password-1234",
        actorAccountId: adminId,
      });
      expect(added.ok).toBe(true);
      const keyRes = store.createAgentKey({
        accountId,
        name: "test-agent",
        nameKey: "test-agent",
        tier: "organize-intake",
      });
      expect(keyRes.ok).toBe(true);
      if (spec.disabled) {
        const disabled = store.disableAccount({
          targetAccountId: accountId,
          actorAccountId: adminId,
        });
        expect(disabled.ok).toBe(true);
      }
      const catalog = join(libraryHome, ".sciretriever", "catalog.sqlite");
      if (!spec.uninitialized) {
        if (spec.missingAddition) {
          initializeCatalogWithoutAddition(catalog, spec.missingAddition);
        } else {
          await initializeCatalogSchema(catalog);
        }
      }
      created.push({
        account_id: accountId,
        username: spec.username,
        library_home: libraryHome,
        catalog,
        agentKey: keyRes.ok ? keyRes.key : "",
      });
    }
  } finally {
    store.close();
  }
  return { home, adminId, adminCatalog, members: created };
}

function expectedMissingAdditions(catalogPath: string): readonly string[] {
  const db = new DatabaseSync(catalogPath, { readOnly: true });
  try {
    const installed = new Set(
      (
        db.prepare("SELECT name FROM catalog_schema_additions").all() as {
          name: string;
        }[]
      ).map((row) => row.name),
    );
    return CATALOG_ADDITIONS.map((entry) => entry.name).filter(
      (name) => !installed.has(name),
    );
  } finally {
    db.close();
  }
}

async function runUpgradeCli(home: string, extraArgs: readonly string[] = []) {
  let stdout = "";
  let stderr = "";
  const result = await runCli(
    ["storage", "upgrade-libraries", "--json", ...extraArgs],
    {
      home,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    },
  );
  return {
    code: result.code,
    stdout,
    stderr,
    report: stdout.trim()
      ? (JSON.parse(stdout) as UpgradeLibrariesReport)
      : null,
  };
}

describe("storage upgrade-libraries and supervisor auto-upgrade", () => {
  it("upgrades two member libraries (including disabled), skips up-to-date admin and uninitialized libraries, and leaks no extra personal info", async () => {
    const env = await setupMultiAccountHome([
      {
        username: "alice",
        missingAddition: JOB_SOURCE_STATISTICS_ADDITION.name,
      },
      {
        username: "bob",
        disabled: true,
        missingAddition: JOB_SOURCE_STATISTICS_ADDITION.name,
      },
      { username: "carol", uninitialized: true },
    ]);

    const expectedByMember = new Map(
      env.members
        .slice(0, 2)
        .map((member) => [
          member.account_id,
          expectedMissingAdditions(member.catalog),
        ]),
    );
    for (const missing of expectedByMember.values()) {
      expect(missing.length).toBeGreaterThan(0);
    }

    const first = await runUpgradeCli(env.home);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.report?.ok).toBe(true);
    expect(first.stdout).not.toContain("Private Display Name");

    const byId = new Map(
      first.report!.libraries.map((entry) => [entry.account_id, entry]),
    );
    expect(byId.get(env.adminId)).toMatchObject({
      account_id: env.adminId,
      status: "up-to-date",
      applied: [],
      error: null,
    });
    for (const member of env.members.slice(0, 2)) {
      const row = byId.get(member.account_id)!;
      expect(row.status).toBe("upgraded");
      expect(row.error).toBeNull();
      expect(row.applied).toEqual(
        expectedByMember.get(member.account_id)!.map((name) => ({
          name,
          duration_ms: expect.any(Number),
        })),
      );
      expect(await inspectCatalogSchema(member.catalog)).toMatchObject({
        status: "ready",
      });
    }
    expect(byId.get(env.members[2]!.account_id)).toMatchObject({
      status: "not-initialized",
      applied: [],
      error: null,
    });

    // Idempotent second run skips all already-upgraded libraries.
    const second = await runUpgradeCli(env.home);
    expect(second.code).toBe(0);
    expect(
      second.report!.libraries.every(
        (entry) => entry.applied.length === 0 && entry.error === null,
      ),
    ).toBe(true);

    // Rejects global --account on storage upgrade-libraries.
    const rejected = await runCli(
      ["--account", "alice", "storage", "upgrade-libraries", "--json"],
      { home: env.home, stdout: () => {}, stderr: () => {} },
    );
    expect(rejected.code).toBe(2);
  }, 40000);

  it("fails fast with write-admission-conflict on an occupied library while upgrading others and returning non-zero; refuses fingerprint mismatch", async () => {
    const env = await setupMultiAccountHome([
      {
        username: "alice",
        missingAddition: JOB_SOURCE_STATISTICS_ADDITION.name,
      },
      {
        username: "bob",
        missingAddition: JOB_SOURCE_STATISTICS_ADDITION.name,
      },
    ]);
    const [alice, bob] = env.members;
    const expectedBobApplied = expectedMissingAdditions(bob!.catalog);
    expect(expectedBobApplied.length).toBeGreaterThan(0);

    const lock = await acquireCatalogWriteLock(alice!.catalog);
    const started = performance.now();
    let occupiedRun: Awaited<ReturnType<typeof runUpgradeCli>>;
    try {
      occupiedRun = await runUpgradeCli(env.home);
    } finally {
      await lock.release();
    }
    const elapsedMs = performance.now() - started;

    // Must fail fast without waiting for CatalogWriteAdmission's 10s waitMs.
    expect(elapsedMs).toBeLessThan(4000);
    expect(occupiedRun.code).not.toBe(0);
    expect(occupiedRun.report?.ok).toBe(false);
    const byId = new Map(
      occupiedRun.report!.libraries.map((entry) => [entry.account_id, entry]),
    );
    expect(byId.get(env.adminId)).toMatchObject({
      status: "up-to-date",
      applied: [],
      error: null,
    });
    expect(byId.get(alice!.account_id)).toMatchObject({
      status: "failed",
      applied: [],
      error: { code: "write-admission-conflict" },
    });
    expect(byId.get(bob!.account_id)).toMatchObject({
      status: "upgraded",
      applied: expectedBobApplied.map((name) => ({
        name,
        duration_ms: expect.any(Number),
      })),
      error: null,
    });
    expect(await inspectCatalogSchema(bob!.catalog)).toMatchObject({
      status: "ready",
    });

    // Tamper an already-installed addition fingerprint on alice's catalog: must refuse without forcing.
    const badFingerprint = "0".repeat(64);
    const db = new DatabaseSync(alice!.catalog);
    try {
      db.prepare(
        "UPDATE catalog_schema_additions SET ddl_fingerprint = ? WHERE name = ?",
      ).run(badFingerprint, ARCHIVE_ISSUES_ADDITION.name);
    } finally {
      db.close();
    }
    const mismatchRun = await runUpgradeCli(env.home);
    expect(mismatchRun.code).not.toBe(0);
    const aliceMismatch = mismatchRun.report!.libraries.find(
      (entry) => entry.account_id === alice!.account_id,
    );
    expect(aliceMismatch).toMatchObject({
      status: "failed",
      applied: [],
      error: {
        code: "catalog-schema-refused",
        reason: "catalog-integrity-refused",
      },
    });
    const verifyDb = new DatabaseSync(alice!.catalog, { readOnly: true });
    try {
      const row = verifyDb
        .prepare(
          "SELECT ddl_fingerprint FROM catalog_schema_additions WHERE name = ?",
        )
        .get(ARCHIVE_ISSUES_ADDITION.name) as { ddl_fingerprint: string };
      expect(row.ddl_fingerprint).toBe(badFingerprint);
    } finally {
      verifyDb.close();
    }
  }, 40000);

  it("auto-upgrades a member library in web supervisor on catalog-addition-required, restarts once, and serves waiting requests", async () => {
    const env = await setupMultiAccountHome([
      {
        username: "alice",
        missingAddition: JOB_SOURCE_STATISTICS_ADDITION.name,
      },
      {
        username: "broken",
        missingAddition: JOB_SOURCE_STATISTICS_ADDITION.name,
      },
    ]);
    const [alice, broken] = env.members;

    // Make `broken` fail auto-upgrade due to a tampered earlier fingerprint, while
    // keeping `catalog-addition-required` impossible to upgrade automatically.
    const brokenDb = new DatabaseSync(broken!.catalog);
    try {
      brokenDb
        .prepare(
          "UPDATE catalog_schema_additions SET ddl_fingerprint = ? WHERE name = ?",
        )
        .run("f".repeat(64), ARCHIVE_ISSUES_ADDITION.name);
    } finally {
      brokenDb.close();
    }

    const server = await startWebSupervisor({
      home: env.home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      retryDelays: [300, 600, 1200],
    });
    servers.push(server);
    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    // Two concurrent requests to alice's library both wait through auto-upgrade + restart and succeed.
    const [res1, res2] = await Promise.all([
      fetch(`${origin}/api/v1/intake/agent-guide`, {
        headers: { Authorization: `Bearer ${alice!.agentKey}` },
      }),
      fetch(`${origin}/api/v1/intake/agent-guide`, {
        headers: { Authorization: `Bearer ${alice!.agentKey}` },
      }),
    ]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(await inspectCatalogSchema(alice!.catalog)).toMatchObject({
      status: "ready",
    });

    // Un-upgradable catalog fails cleanly with 503 library-unavailable without looping.
    const brokenRes = await fetch(`${origin}/api/v1/intake/agent-guide`, {
      headers: { Authorization: `Bearer ${broken!.agentKey}` },
    });
    expect(brokenRes.status).toBe(503);
    expect(await brokenRes.json()).toMatchObject({
      code: "library-unavailable",
    });
  }, 60000);

  it("rejects startWebSupervisor with web-stopped-before-ready when stopped during admin auto-upgrade before restart (M07)", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-m07-"));
    tempHomes.push(home);
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      '[execution]\nmax_concurrency=1\n[sources.acquisition]\nmode="custom"\nproviders=[]\n',
      { mode: 0o600 },
    );
    const missingAddition = CATALOG_ADDITIONS.at(-1)!.name;
    initializeCatalogWithoutAddition(
      join(home, ".sciretriever", "catalog.sqlite"),
      missingAddition,
    );

    const sentFlag = join(home, "startup-failed-sent.flag");
    const exitFlag = join(home, "allow-exit.flag");
    const fakeWorker = join(home, "fake-worker.mjs");
    await writeFile(
      fakeWorker,
      `import { existsSync, writeFileSync } from "node:fs";
process.on("message", (msg) => {
  if (!msg || msg.command !== "start") return;
  process.send(
    {
      event: "startup-failed",
      version: 1,
      generation: msg.generation,
      code: "catalog-addition-required",
      addition: ${JSON.stringify(missingAddition)},
      reason: "missing addition",
    },
    () => writeFileSync(${JSON.stringify(sentFlag)}, "1"),
  );
  const timer = setInterval(() => {
    if (existsSync(${JSON.stringify(exitFlag)})) {
      clearInterval(timer);
      process.exit(1);
    }
  }, 20);
  setTimeout(() => process.exit(1), 5000).unref();
});
`,
      { mode: 0o700 },
    );

    const controller = new AbortController();
    const starting = startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      signal: controller.signal,
      workerEntry: fakeWorker,
      retryDelays: [300, 600, 1200],
    });
    // Avoid unhandled rejection while waiting for flags.
    void starting.catch(() => undefined);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        await stat(sentFlag);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    // Wait briefly so parent IPC receives startup-failed and enters auto-upgrade before stop.
    await new Promise((r) => setTimeout(r, 150));

    controller.abort();
    await writeFile(exitFlag, "1");

    const outcome = await Promise.race([
      starting.then(
        () => ({ kind: "resolved" as const }),
        (error) => ({ kind: "rejected" as const, error }),
      ),
      new Promise<{ kind: "timeout" }>((resolve) =>
        setTimeout(() => resolve({ kind: "timeout" }), 3000),
      ),
    ]);
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind === "rejected") {
      expect(outcome.error).toMatchObject({ code: "web-stopped-before-ready" });
    }
  }, 30000);

  it("skips confirmed empty deployment whose .sciretriever dir does not exist yet while still failing on missing library_home, unsafe symlink, or unreadable dir (C02)", async () => {
    // 1. Fresh empty deployment: HOME exists, .sciretriever does not exist yet -> skipped as not-initialized.
    const emptyHome = await mkdtemp(join(tmpdir(), "sciretriever-c02-empty-"));
    tempHomes.push(emptyHome);
    const emptyRun = await runUpgradeCli(emptyHome);
    expect(emptyRun.code).toBe(0);
    expect(emptyRun.report?.ok).toBe(true);
    expect(emptyRun.report?.libraries).toEqual([
      expect.objectContaining({
        account_id: "admin",
        status: "not-initialized",
        applied: [],
        error: null,
      }),
    ]);

    // 2. Multi-account home: distinguish uninitialized member dir vs missing root, symlink, and EACCES.
    const env = await setupMultiAccountHome([
      { username: "empty-member", uninitialized: true },
      { username: "missing-root", uninitialized: true },
      { username: "symlink-root", uninitialized: true },
      { username: "unreadable-root", uninitialized: true },
    ]);
    const [emptyMember, missingRoot, symlinkRoot, unreadableRoot] = env.members;

    // empty-member: library_home exists, remove .sciretriever -> confirmed uninitialized.
    await rm(join(emptyMember!.library_home, ".sciretriever"), {
      recursive: true,
      force: true,
    });
    // missing-root: remove entire library_home (simulating unmounted/deleted storage dir) -> must fail ENOENT.
    await rm(missingRoot!.library_home, { recursive: true, force: true });
    // symlink-root: replace library_home with a symlink to a real dir without .sciretriever -> must refuse unsafe path.
    const symlinkTarget = join(env.home, "symlink-target");
    await mkdir(symlinkTarget, { mode: 0o700 });
    await rm(symlinkRoot!.library_home, { recursive: true, force: true });
    await symlink(symlinkTarget, symlinkRoot!.library_home);
    // unreadable-root: remove .sciretriever and deny permissions on library_home -> must fail EACCES (non-root).
    await rm(join(unreadableRoot!.library_home, ".sciretriever"), {
      recursive: true,
      force: true,
    });
    const isRoot = process.getuid?.() === 0;
    if (!isRoot) {
      await chmod(unreadableRoot!.library_home, 0o000);
    }

    try {
      const res = await runUpgradeCli(env.home);
      expect(res.code).not.toBe(0);
      expect(res.report?.ok).toBe(false);
      const byId = new Map(
        res.report!.libraries.map((entry) => [entry.account_id, entry]),
      );
      expect(byId.get(emptyMember!.account_id)).toMatchObject({
        status: "not-initialized",
        applied: [],
        error: null,
      });
      expect(byId.get(missingRoot!.account_id)).toMatchObject({
        status: "failed",
        error: { code: "ENOENT" },
      });
      expect(byId.get(symlinkRoot!.account_id)).toMatchObject({
        status: "failed",
        error: { code: "catalog-schema-refused", reason: "target-path-unsafe" },
      });
      if (!isRoot) {
        expect(byId.get(unreadableRoot!.account_id)).toMatchObject({
          status: "failed",
          error: { code: "EACCES" },
        });
      }
    } finally {
      if (!isRoot) {
        await chmod(unreadableRoot!.library_home, 0o700);
      }
    }
  }, 30000);

  it("restarts once when concurrent upgrade already brought the catalog up-to-date while supervisor waited for worker exit", async () => {
    const missingAddition = CATALOG_ADDITIONS.at(-1)!.name;
    const env = await setupMultiAccountHome([
      { username: "alice", missingAddition },
      { username: "uninit", uninitialized: true },
    ]);
    const [alice, uninit] = env.members;

    // 1. Concurrent deployment upgrade finishes while supervisor is waiting for old worker exit.
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    let restarted = 0;
    let terminalFailures = 0;
    const upgrade = handleWorkerStartupFailure({
      accountId: alice!.account_id,
      generation: 1,
      systemHome: env.home,
      libraryHome: alice!.library_home,
      message: {
        code: "catalog-addition-required",
        addition: missingAddition,
        reason: "missing addition",
      },
      canAutoUpgrade: true,
      isActive: () => true,
      waitForExit: () => exitPromise,
      onRestart: () => {
        restarted++;
      },
      onTerminalFailure: () => {
        terminalFailures++;
      },
    });
    expect(upgrade).not.toBeNull();
    const external = await upgradeCatalogAdditions(alice!.catalog);
    expect(external.status).toBe("upgraded");

    resolveExit();
    await upgrade!.run;
    expect(restarted).toBe(1);
    expect(terminalFailures).toBe(0);

    // 2. If the catalog is missing (not-initialized) when worker exits, still fail terminally.
    let uninitRestarted = 0;
    let uninitFailed = 0;
    const uninitUpgrade = handleWorkerStartupFailure({
      accountId: uninit!.account_id,
      generation: 1,
      systemHome: env.home,
      libraryHome: uninit!.library_home,
      message: {
        code: "catalog-addition-required",
        addition: missingAddition,
        reason: "missing addition",
      },
      canAutoUpgrade: true,
      isActive: () => true,
      waitForExit: async () => {},
      onRestart: () => {
        uninitRestarted++;
      },
      onTerminalFailure: () => {
        uninitFailed++;
      },
    });
    expect(uninitUpgrade).not.toBeNull();
    await uninitUpgrade!.run;
    expect(uninitRestarted).toBe(0);
    expect(uninitFailed).toBe(1);
  }, 30000);

  it("checks all libraries read-only via --check without taking locks or writing catalog/WAL", async () => {
    const missingAddition = CATALOG_ADDITIONS.at(-1)!.name;
    const env = await setupMultiAccountHome([
      { username: "alice", missingAddition },
      { username: "uninit", uninitialized: true },
    ]);
    const [alice, uninit] = env.members;
    const snap = (p: string) =>
      [p, `${p}-wal`].map((f) => {
        try {
          return createHash("sha256").update(readFileSync(f)).digest("hex");
        } catch {
          return null;
        }
      });
    const runCheck = async () => {
      let stdout = "";
      const res = await runCli(
        ["storage", "upgrade-libraries", "--check", "--json"],
        {
          home: env.home,
          stdout: (chunk) => {
            stdout += chunk;
          },
          stderr: () => {},
        },
      );
      return {
        code: res.code,
        report: JSON.parse(stdout) as UpgradeLibrariesCheckReport,
      };
    };

    const lock = await acquireCatalogWriteLock(alice!.catalog);
    const before = snap(alice!.catalog);
    try {
      const checked = await runCheck();
      expect(checked.code).toBe(3);
      expect(checked.report.ok).toBe(true);
      expect(checked.report.needs_upgrade).toBe(true);
      expect(
        checked.report.libraries.find(
          (l) => l.account_id === alice!.account_id,
        ),
      ).toMatchObject({
        status: "needs-upgrade",
        missing_addition: missingAddition,
        error: null,
      });
      expect(
        checked.report.libraries.find(
          (l) => l.account_id === uninit!.account_id,
        ),
      ).toMatchObject({ status: "not-initialized", missing_addition: null });
      expect(snap(alice!.catalog)).toEqual(before);
    } finally {
      await lock.release();
    }

    await upgradeCatalogAdditions(alice!.catalog);
    const clean = await runCheck();
    expect(clean.code).toBe(0);
    expect(clean.report.ok).toBe(true);
    expect(clean.report.needs_upgrade).toBe(false);

    // Unreadable/unsafe target reports failed (exit 3) while checking others.
    await mkdir(join(uninit!.library_home, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    await symlink(join(env.home, "missing-target.sqlite"), uninit!.catalog);
    const failed = await runCheck();
    expect(failed.code).toBe(3);
    expect(failed.report.ok).toBe(false);
    expect(
      failed.report.libraries.find((l) => l.account_id === uninit!.account_id),
    ).toMatchObject({ status: "failed", missing_addition: null });
    expect(
      failed.report.libraries.find((l) => l.account_id === alice!.account_id),
    ).toMatchObject({ status: "up-to-date", missing_addition: null });
  }, 30000);
});
