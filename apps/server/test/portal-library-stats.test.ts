import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseAccountLibraryStats,
  parseAccountMeasureDiskResult,
  parseAccountUsageHistory,
  parseAccountsDataRoot,
  type AccountLibraryStats,
} from "@sciretriever/contracts";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import { parseConfiguration } from "../src/configuration/index.js";
import {
  ACCOUNTS_SCHEMA_VERSION,
  AccountStore,
  accountsDbPath,
} from "../src/workbench/account-store.js";
import {
  readDataRootDiskSpace,
  validateAndPrepareDataRoot,
} from "../src/workbench/data-root-fs.js";
import {
  LIBRARY_DISK_MEASURE_INTERVAL_MS,
  LibraryStatsService,
  accountsLibraryStatsPath,
  measureDiskUsage,
  resolveAccountDiskRoots,
} from "../src/workbench/library-stats.js";
import {
  WORKBENCH_TEST_PASSWORD,
  portalLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const tempDirs: string[] = [];
const openStores: AccountStore[] = [];
const openStats: LibraryStatsService[] = [];
const openSupervisors: { server: WebSupervisor; dirs: string[] }[] = [];

async function makeTempDir(prefix = "sr-stats-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const item of openSupervisors.splice(0)) {
    await item.server.close();
    for (const dir of item.dirs) {
      await chmod(dir, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
  for (const stats of openStats.splice(0)) {
    await stats.close();
  }
  for (const store of openStores.splice(0)) {
    store.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await chmod(dir, 0o700).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

const SAMPLE_EXT4_MOUNT =
  "31 1 259:6 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p1 rw\n";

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

async function loginMemberAndChangePassword(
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

async function waitForCondition<T>(
  probe: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== null && result !== false && result !== undefined) {
      return result;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Disk usage measurement & cache (spec §12.1)", () => {
  it("counts st_blocks*512, deduplicates hard links, ignores symlinks, and yields event loop in batches", async () => {
    const root = await makeTempDir("sr-disk-");
    const libDir = join(root, "lib");
    const outsideDir = join(root, "outside");
    await mkdir(join(libDir, "nested"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const fileA = join(libDir, "a.bin");
    const fileAHardLink = join(libDir, "nested", "a-hardlink.bin");
    await writeFile(fileA, Buffer.alloc(16 * 1024, 0xab));
    await link(fileA, fileAHardLink);

    const outsideFile = join(outsideDir, "big.bin");
    await writeFile(outsideFile, Buffer.alloc(128 * 1024, 0xcd));
    await symlink(outsideFile, join(libDir, "link-to-file.bin"));
    await symlink(outsideDir, join(libDir, "link-to-dir"));

    const statA = await lstat(fileA, { bigint: true });
    const expectedBytes = Number(statA.blocks * 512n);
    expect(expectedBytes).toBeGreaterThan(0);

    const measured = await measureDiskUsage([libDir]);
    expect(measured).toBe(expectedBytes);

    // Event-loop yielding across batches: create 80 files with batchSize=16.
    const manyDir = join(root, "many");
    await mkdir(manyDir, { recursive: true });
    for (let i = 0; i < 80; i++) {
      await writeFile(join(manyDir, `f-${i}.txt`), `payload-${i}`);
    }
    let yields = 0;
    let timerRanDuringWalk = false;
    const walkPromise = measureDiskUsage([manyDir], {
      batchSize: 16,
      onBatchYield: () => {
        yields++;
      },
    });
    const timerPromise = new Promise<void>((resolveTimer) => {
      setTimeout(() => {
        timerRanDuringWalk = true;
        resolveTimer();
      }, 0);
    });
    await Promise.all([walkPromise, timerPromise]);
    expect(yields).toBeGreaterThanOrEqual(4);
    expect(timerRanDuringWalk).toBe(true);
  });

  it("resolves admin disk roots to [paths] catalog + artifact_root only, and member roots to library_home", () => {
    const sysHome = "/srv/sciretriever-home";
    const cfg = parseConfiguration(`
[paths]
catalog_path = "/data/admin/catalog.sqlite"
artifact_root = "/data/admin/artifacts"
`);
    expect(
      resolveAccountDiskRoots({ library_home: sysHome }, sysHome, cfg),
    ).toEqual([
      "/data/admin/catalog.sqlite",
      "/data/admin/catalog.sqlite-wal",
      "/data/admin/catalog.sqlite-shm",
      "/data/admin/catalog.sqlite-journal",
      "/data/admin/artifacts",
    ]);
    expect(
      resolveAccountDiskRoots(
        { library_home: "/data/accounts/member-1" },
        sysHome,
        cfg,
      ),
    ).toEqual(["/data/accounts/member-1"]);
  });

  it("enforces 6-hour minimum interval for auto scans and global single-library concurrency", async () => {
    const home = await makeTempDir("sr-stats-sched-");
    let currentMs = Date.parse("2026-12-10T00:00:00.000Z");
    const calls: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;
    const gates = new Map<string, () => void>();

    const service = await LibraryStatsService.open({
      home,
      now: () => new Date(currentMs),
      resolveRoots: async (id) => [join(home, id)],
      measureDisk: async (roots) => {
        const id = roots[0]!.slice(home.length + 1);
        calls.push(id);
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        await new Promise<void>((done) => {
          gates.set(id, done);
        });
        activeCount--;
        return id === "acc-1" ? 4096 : id === "acc-2" ? 8192 : 12288;
      },
    });
    openStats.push(service);

    // Queue three libraries concurrently: only one runs at a time.
    expect(service.scheduleIfDue("acc-1")).toBe(true);
    expect(service.scheduleIfDue("acc-2")).toBe(true);
    expect(service.scheduleIfDue("acc-3")).toBe(true);
    // Duplicate requestMeasure while active or queued is idempotent and reports measuring: true.
    expect(service.requestMeasure("acc-1").measuring).toBe(true);
    expect(service.requestMeasure("acc-2").measuring).toBe(true);

    await waitForCondition(async () => gates.has("acc-1"));
    expect(activeCount).toBe(1);
    expect(calls).toEqual(["acc-1"]);
    gates.get("acc-1")!();
    gates.delete("acc-1");

    await waitForCondition(async () => gates.has("acc-2"));
    expect(activeCount).toBe(1);
    expect(calls).toEqual(["acc-1", "acc-2"]);
    gates.get("acc-2")!();
    gates.delete("acc-2");

    await waitForCondition(async () => gates.has("acc-3"));
    expect(activeCount).toBe(1);
    gates.get("acc-3")!();
    gates.delete("acc-3");

    await service.waitForIdle();
    expect(maxConcurrent).toBe(1);
    expect(calls).toEqual(["acc-1", "acc-2", "acc-3"]);
    expect(service.getStats("acc-1")).toEqual({
      literatures: null,
      literatures_at: null,
      disk_bytes: 4096,
      disk_at: "2026-12-10T00:00:00.000Z",
      measuring: false,
    });

    // Within 6 hours (5h59m later): auto scheduleIfDue must NOT re-measure.
    currentMs += LIBRARY_DISK_MEASURE_INTERVAL_MS - 60_000;
    expect(service.scheduleIfDue("acc-1")).toBe(false);
    expect(calls).toEqual(["acc-1", "acc-2", "acc-3"]);

    // After 6 hours: auto scheduleIfDue re-measures.
    currentMs += 60_000;
    expect(service.scheduleIfDue("acc-1")).toBe(true);
    await waitForCondition(async () => gates.has("acc-1"));
    gates.get("acc-1")!();
    gates.delete("acc-1");
    await service.waitForIdle();
    expect(calls).toEqual(["acc-1", "acc-2", "acc-3", "acc-1"]);
    expect(service.getStats("acc-1").disk_at).toBe("2026-12-10T06:00:00.000Z");
  });

  it("persists cache with 0600 permissions and recovers cleanly when cache is missing or corrupted", async () => {
    const home = await makeTempDir("sr-stats-cache-");
    const libDir = join(home, "member-lib");
    await mkdir(libDir, { recursive: true });
    await writeFile(join(libDir, "sample.bin"), Buffer.alloc(8192, 0x55));
    const expectedBytes = Number(
      (await lstat(join(libDir, "sample.bin"), { bigint: true })).blocks * 512n,
    );

    const service1 = await LibraryStatsService.open({
      home,
      resolveRoots: async () => [libDir],
    });
    openStats.push(service1);
    await service1.recordLiteratures("acc-a", 7);
    service1.scheduleIfDue("acc-a");
    await service1.waitForIdle();

    const cachePath = accountsLibraryStatsPath(home);
    const cacheStat = await stat(cachePath);
    if (process.platform !== "win32") {
      expect(cacheStat.mode & 0o777).toBe(0o600);
    }
    const raw = JSON.parse(await readFile(cachePath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(raw["acc-a"]).toMatchObject({
      literatures: 7,
      disk_bytes: expectedBytes,
    });
    await service1.close();

    // 1. Delete cache file -> reopen treats as empty and re-measures cleanly.
    await rm(cachePath);
    const service2 = await LibraryStatsService.open({
      home,
      resolveRoots: async () => [libDir],
    });
    openStats.push(service2);
    expect(service2.getStats("acc-a")).toEqual({
      literatures: null,
      literatures_at: null,
      disk_bytes: null,
      disk_at: null,
      measuring: false,
    });
    expect(service2.scheduleIfDue("acc-a")).toBe(true);
    await service2.waitForIdle();
    expect(service2.getStats("acc-a").disk_bytes).toBe(expectedBytes);
    await service2.close();

    // 2. Corrupt cache file with garbage JSON -> reopen recovers and replaces atomically with 0600 JSON.
    await writeFile(cachePath, "{corrupt-json!!!", { mode: 0o644 });
    const service3 = await LibraryStatsService.open({
      home,
      resolveRoots: async () => [libDir],
    });
    openStats.push(service3);
    expect(service3.getStats("acc-a").disk_bytes).toBeNull();
    expect(service3.scheduleIfDue("acc-a")).toBe(true);
    await service3.waitForIdle();
    expect(service3.getStats("acc-a").disk_bytes).toBe(expectedBytes);
    const repairedStat = await stat(cachePath);
    if (process.platform !== "win32") {
      expect(repairedStat.mode & 0o777).toBe(0o600);
    }
    expect(
      JSON.parse(await readFile(cachePath, "utf8"))["acc-a"].disk_bytes,
    ).toBe(expectedBytes);
  });
});

describe("AccountStore usage history & data-root validation (spec §§12.2–12.3)", () => {
  it("reads 12 months from usage_monthly most-recent-first, fills 0 for empty months, and leaves schema at v3", async () => {
    const home = await makeTempDir("sr-usage-hist-");
    const store = await AccountStore.open(home, {
      initialKey: WORKBENCH_TEST_PASSWORD,
      keySource: "configured-password",
    });
    openStores.push(store);
    expect(store.schemaVersion).toBe(3);
    expect(ACCOUNTS_SCHEMA_VERSION).toBe(3);

    const admin = store.findAdminAccount()!;
    store.recordUsage({
      accountId: admin.account_id,
      month: "2026-12",
      at: "2026-12-05T00:00:00.000Z",
      category: "agents",
      amount: 1200,
    });
    store.recordUsage({
      accountId: admin.account_id,
      month: "2026-12",
      at: "2026-12-06T00:00:00.000Z",
      category: "parsing",
      amount: 15,
    });
    store.recordUsage({
      accountId: admin.account_id,
      month: "2026-10",
      at: "2026-10-10T00:00:00.000Z",
      category: "agents",
      amount: 450,
    });
    // Outside 12-month window (13 months ago): must be excluded.
    store.recordUsage({
      accountId: admin.account_id,
      month: "2025-12",
      at: "2025-12-01T00:00:00.000Z",
      category: "agents",
      amount: 9999,
    });

    const history = parseAccountUsageHistory(
      store.getUsageHistory(admin.account_id, new Date(2026, 11, 10)),
    );
    expect(history.months).toHaveLength(12);
    expect(history.months[0]).toEqual({
      month: "2026-12",
      agents: 1200,
      parsing: 15,
    });
    expect(history.months[1]).toEqual({
      month: "2026-11",
      agents: 0,
      parsing: 0,
    });
    expect(history.months[2]).toEqual({
      month: "2026-10",
      agents: 450,
      parsing: 0,
    });
    expect(history.months[11]).toEqual({
      month: "2026-01",
      agents: 0,
      parsing: 0,
    });
    expect(history.months.some((m) => m.month === "2025-12")).toBe(false);
  });

  it("validates data_root with all three reason codes and creates absent dir as 0700", async () => {
    const base = await makeTempDir("sr-dr-val-");
    const readMountInfo = async () => SAMPLE_EXT4_MOUNT;

    // 1. Not absolute.
    expect(
      await validateAndPrepareDataRoot("relative/accounts", { readMountInfo }),
    ).toMatchObject({ ok: false, code: "accounts-data-root-not-absolute" });
    expect(
      await validateAndPrepareDataRoot("   ", { readMountInfo }),
    ).toMatchObject({ ok: false, code: "accounts-data-root-not-absolute" });

    // 2. Not writable: missing grandparent, file-not-dir, read-only existing dir.
    expect(
      await validateAndPrepareDataRoot(join(base, "missing-parent", "leaf"), {
        readMountInfo,
      }),
    ).toMatchObject({ ok: false, code: "accounts-data-root-not-writable" });

    const regularFile = join(base, "not-a-dir");
    await writeFile(regularFile, "x");
    expect(
      await validateAndPrepareDataRoot(regularFile, { readMountInfo }),
    ).toMatchObject({ ok: false, code: "accounts-data-root-not-writable" });

    const roDir = join(base, "readonly-dir");
    await mkdir(roDir, { mode: 0o500 });
    try {
      expect(
        await validateAndPrepareDataRoot(roDir, { readMountInfo }),
      ).toMatchObject({ ok: false, code: "accounts-data-root-not-writable" });
    } finally {
      await chmod(roDir, 0o700);
    }

    // 3. Unsupported filesystem (must NOT create absent subdir).
    const nfsMountDir = join(base, "nfs-mount");
    await mkdir(nfsMountDir, { mode: 0o700 });
    const nfsChild = join(nfsMountDir, "should-not-create");
    const nfsCheck = await validateAndPrepareDataRoot(nfsChild, {
      readMountInfo: async () =>
        `${SAMPLE_EXT4_MOUNT}50 31 0:40 / ${nfsMountDir} rw - nfs4 10.0.0.1:/exp rw\n`,
    });
    expect(nfsCheck).toMatchObject({
      ok: false,
      code: "accounts-data-root-unsupported",
    });
    await expect(stat(nfsChild)).rejects.toThrow();

    // 4. Absent dir under writable local parent -> created with mode 0700.
    const freshRoot = join(base, "fresh-data-root");
    const okRes = await validateAndPrepareDataRoot(freshRoot, {
      readMountInfo,
    });
    expect(okRes).toEqual({ ok: true, path: freshRoot, created: true });
    const st = await stat(freshRoot);
    expect(st.isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o700);
    }

    const space = await readDataRootDiskSpace(freshRoot);
    expect(space.total_bytes).toBeGreaterThan(0);
    expect(space.free_bytes).toBeGreaterThanOrEqual(0);
    expect(space.free_bytes!).toBeLessThanOrEqual(space.total_bytes!);
  });
});

describe("Portal Phase 5 integration: routes, library-stats IPC, usage-history, data-root (spec §§12.1–12.4)", () => {
  it("enforces admin-only 403, updates literature count via IPC on ready/import/trash, serves usage-history & measure-disk, and updates data-root with audit", async () => {
    const home = await makeTempDir("sr-p5-home-");
    const oldDataRoot = await makeTempDir("sr-p5-old-root-");
    const newDataRootParent = await makeTempDir("sr-p5-new-parent-");
    const nfsDir = await makeTempDir("sr-p5-nfs-");
    const roDir = await makeTempDir("sr-p5-ro-");
    await chmod(roDir, 0o500);

    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    const configPath = join(home, ".sciretriever", "config.toml");
    await writeFile(
      configPath,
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
        `data_root = ${JSON.stringify(oldDataRoot)}`,
        "default_agents_quota = 500000",
        "",
        "[accounts.model_weights]",
        '"openai/test" = 1.5',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const pinnedNow = new Date(2026, 11, 10, 12, 0, 0);
    const readMountInfo = async () =>
      [
        SAMPLE_EXT4_MOUNT.trim(),
        `50 31 0:40 / ${nfsDir} rw - nfs4 10.0.0.5:/export rw`,
      ].join("\n");

    const server = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      readMountInfo,
      now: () => pinnedNow,
    });
    openSupervisors.push({
      server,
      dirs: [home, oldDataRoot, newDataRootParent, nfsDir, roDir],
    });
    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    const adminCookie = await portalLogin(
      origin,
      "admin",
      WORKBENCH_TEST_PASSWORD,
    );
    const admin = await attachClient(origin, adminCookie);

    // 1. Create member Alice under oldDataRoot.
    const createAlice = await admin.call("/api/accounts", {
      username: "alice",
      display_name: "Alice",
      role: "member",
      initial_password: "alice-initial-password",
    });
    expect(createAlice.status).toBe(201);
    const aliceId = ((await createAlice.json()) as { account: { id: string } })
      .account.id;

    // 2. Before Alice opens her library, admin sees admin.literatures === 0 (reported on ready)
    //    and alice.literatures === null; disk stats eventually finish in background.
    const initialAccounts = (await (
      await admin.call("/api/accounts")
    ).json()) as {
      accounts: Array<{
        id: string;
        username: string;
        library_stats: AccountLibraryStats;
      }>;
    };
    const adminRow = initialAccounts.accounts.find(
      (a) => a.username === "admin",
    )!;
    const aliceRow = initialAccounts.accounts.find(
      (a) => a.username === "alice",
    )!;
    expect(parseAccountLibraryStats(adminRow.library_stats).literatures).toBe(
      0,
    );
    expect(adminRow.library_stats.literatures_at).not.toBeNull();
    expect(
      parseAccountLibraryStats(aliceRow.library_stats).literatures,
    ).toBeNull();
    expect(aliceRow.library_stats.literatures_at).toBeNull();

    // 3. Seed usage_monthly for Alice (2026-12 and 2026-10) directly in accounts.sqlite
    //    and verify GET /api/accounts/<aliceId>/usage-history works while Alice's library is CLOSED.
    {
      const db = new DatabaseSync(accountsDbPath(home));
      try {
        db.prepare(
          "INSERT INTO usage_monthly(account_id, month, category, amount) VALUES(?, ?, ?, ?)",
        ).run(aliceId, "2026-12", "agents", 2400);
        db.prepare(
          "INSERT INTO usage_monthly(account_id, month, category, amount) VALUES(?, ?, ?, ?)",
        ).run(aliceId, "2026-10", "parsing", 9);
      } finally {
        db.close();
      }
    }
    const histRes = await admin.call(`/api/accounts/${aliceId}/usage-history`);
    expect(histRes.status).toBe(200);
    const hist = parseAccountUsageHistory(await histRes.json());
    expect(hist.months).toHaveLength(12);
    expect(hist.months[0]).toEqual({
      month: "2026-12",
      agents: 2400,
      parsing: 0,
    });
    expect(hist.months[1]).toEqual({
      month: "2026-11",
      agents: 0,
      parsing: 0,
    });
    expect(hist.months[2]).toEqual({
      month: "2026-10",
      agents: 0,
      parsing: 9,
    });
    expect(
      (
        await admin.call(
          "/api/accounts/00000000-0000-4000-8000-000000000000/usage-history",
        )
      ).status,
    ).toBe(404);

    // 4. Write a file in Alice's library while closed, trigger POST /api/accounts/<aliceId>/measure-disk
    //    twice (testing idempotency while measuring/queued), and verify disk_bytes updates.
    const aliceLibHome = join(oldDataRoot, aliceId);
    const aliceBlob = join(aliceLibHome, ".sciretriever", "dummy-asset.bin");
    await writeFile(aliceBlob, Buffer.alloc(16 * 1024, 0x77));
    const expectedAliceBlobBytes = Number(
      (await lstat(aliceBlob, { bigint: true })).blocks * 512n,
    );

    const measure1 = await admin.call(
      `/api/accounts/${aliceId}/measure-disk`,
      {},
    );
    expect(measure1.status).toBe(200);
    const measure1Body = parseAccountMeasureDiskResult(await measure1.json());
    expect(measure1Body.queued).toBe(true);
    const measure2 = await admin.call(
      `/api/accounts/${aliceId}/measure-disk`,
      {},
    );
    expect(measure2.status).toBe(200);
    expect(parseAccountMeasureDiskResult(await measure2.json()).queued).toBe(
      true,
    );

    const aliceMeasured = await waitForCondition(async () => {
      const res = await admin.call("/api/accounts");
      const data = (await res.json()) as {
        accounts: Array<{ id: string; library_stats: AccountLibraryStats }>;
      };
      const row = data.accounts.find((a) => a.id === aliceId);
      if (
        row &&
        !row.library_stats.measuring &&
        row.library_stats.disk_bytes !== null &&
        row.library_stats.disk_bytes >= expectedAliceBlobBytes
      ) {
        return row.library_stats;
      }
      return null;
    });
    expect(aliceMeasured.disk_bytes!).toBeGreaterThanOrEqual(
      expectedAliceBlobBytes,
    );
    expect(aliceMeasured.disk_at).not.toBeNull();

    // 5. Alice logs in: member calling ALL Phase 5 admin routes receives 403 admin-only.
    const aliceCookie = await loginMemberAndChangePassword(
      origin,
      "alice",
      "alice-initial-password",
      "alice-updated-password",
    );
    const alice = await attachClient(origin, aliceCookie);

    for (const [path, body] of [
      ["/api/accounts", undefined],
      [`/api/accounts/${aliceId}/usage-history`, undefined],
      [`/api/accounts/${server.accountId}/usage-history`, undefined],
      [`/api/accounts/${aliceId}/measure-disk`, {}],
      ["/api/accounts/data-root", undefined],
      ["/api/accounts/data-root", { path: join(newDataRootParent, "nope") }],
    ] as const) {
      const res = await alice.call(path, body);
      expect(res.status, `${path} should reject member with 403`).toBe(403);
      expect(await res.json()).toEqual({ code: "admin-only" });
    }

    // Also verify CSRF requirement on admin POST routes.
    const missingCsrf = await fetch(
      `${origin}/api/accounts/data-root?client_id=${admin.grant.client_id}`,
      {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: admin.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: join(newDataRootParent, "no-csrf") }),
      },
    );
    expect(missingCsrf.status).toBe(403);
    expect(await missingCsrf.json()).toEqual({ code: "csrf-required" });

    // 6. library-stats IPC updates Alice's count on worker ready (0), import batch finish (2),
    //    trash delete (1), and trash restore (2), matching the Library page's collected total!
    const aliceReadyStats = await waitForCondition(async () => {
      const res = await admin.call("/api/accounts");
      const data = (await res.json()) as {
        accounts: Array<{ id: string; library_stats: AccountLibraryStats }>;
      };
      const row = data.accounts.find((a) => a.id === aliceId);
      return row?.library_stats.literatures === 0 ? row.library_stats : null;
    });
    expect(aliceReadyStats.literatures).toBe(0);

    const bibtex = [
      "@article{p1,",
      "  title = {First Portal Stats Paper},",
      "  author = {Doe, Jane},",
      "  year = {2025},",
      "  doi = {10.1000/portal-stats-1}",
      "}",
      "@article{p2,",
      "  title = {Second Portal Stats Paper},",
      "  author = {Roe, John},",
      "  year = {2026},",
      "  doi = {10.1000/portal-stats-2}",
      "}",
      "",
    ].join("\n");
    const importRes = await alice.call("/api/import", {
      format: "bibtex",
      content: bibtex,
    });
    expect(importRes.status).toBe(200);
    const importBody = (await importRes.json()) as {
      report: { items: Array<{ literature_id: string | null }> };
    };
    const importedIds = importBody.report.items
      .map((i) => i.literature_id)
      .filter((id): id is string => typeof id === "string");
    expect(importedIds).toHaveLength(2);

    // Check Library page's own collected count matches IPC-reported count (2).
    const libCountsRes = await alice.call("/api/v1/query/library-counts", {
      protocol_version: 1,
      request: { query: { collection_scope: "collected" } },
    });
    expect(libCountsRes.status).toBe(200);
    const libCountsBody = (await libCountsRes.json()) as {
      result: { total: number };
    };
    expect(libCountsBody.result.total).toBe(2);

    await waitForCondition(async () => {
      const res = await admin.call("/api/accounts");
      const data = (await res.json()) as {
        accounts: Array<{ id: string; library_stats: AccountLibraryStats }>;
      };
      return (
        data.accounts.find((a) => a.id === aliceId)?.library_stats
          .literatures === 2
      );
    });

    // Move one paper to trash -> IPC updates count to 1.
    const trashDelete = await alice.call(
      "/api/v1/maintenance/library-trash",
      {
        protocol_version: 1,
        request: {
          operation: "delete",
          selector: { kind: "literatures", literature_ids: [importedIds[0]!] },
        },
      },
      { "X-Sciretriever-Protocol-Version": "1" },
    );
    expect(trashDelete.status).toBe(200);
    await waitForCondition(async () => {
      const res = await admin.call("/api/accounts");
      const data = (await res.json()) as {
        accounts: Array<{ id: string; library_stats: AccountLibraryStats }>;
      };
      return (
        data.accounts.find((a) => a.id === aliceId)?.library_stats
          .literatures === 1
      );
    });

    // Restore from trash -> IPC updates count back to 2.
    const trashRestore = await alice.call(
      "/api/v1/maintenance/library-trash",
      {
        protocol_version: 1,
        request: {
          operation: "restore",
          selector: { kind: "literatures", literature_ids: [importedIds[0]!] },
        },
      },
      { "X-Sciretriever-Protocol-Version": "1" },
    );
    expect(trashRestore.status).toBe(200);
    await waitForCondition(async () => {
      const res = await admin.call("/api/accounts");
      const data = (await res.json()) as {
        accounts: Array<{ id: string; library_stats: AccountLibraryStats }>;
      };
      return (
        data.accounts.find((a) => a.id === aliceId)?.library_stats
          .literatures === 2
      );
    });

    // 7. Data root GET + POST (all 3 error codes, successful change, new member placement,
    //    existing member library_home preserved, and audit entry recorded).
    const getDrRes = await admin.call("/api/accounts/data-root");
    expect(getDrRes.status).toBe(200);
    const drInitial = parseAccountsDataRoot(await getDrRes.json());
    expect(drInitial.path).toBe(oldDataRoot);
    expect(drInitial.supported).toBe(true);
    expect(drInitial.total_bytes).toBeGreaterThan(0);
    expect(drInitial.free_bytes).toBeGreaterThanOrEqual(0);

    // Error code 1: not absolute.
    const errRel = await admin.call("/api/accounts/data-root", {
      path: "relative/path",
    });
    expect(errRel.status).toBe(400);
    expect(await errRel.json()).toEqual({
      code: "accounts-data-root-not-absolute",
    });

    // Error code 2: not writable (read-only dir + missing parent).
    const errRo = await admin.call("/api/accounts/data-root", { path: roDir });
    expect(errRo.status).toBe(400);
    expect(await errRo.json()).toEqual({
      code: "accounts-data-root-not-writable",
    });
    const errMissingParent = await admin.call("/api/accounts/data-root", {
      path: join(newDataRootParent, "no-such-parent", "leaf"),
    });
    expect(errMissingParent.status).toBe(400);
    expect(await errMissingParent.json()).toEqual({
      code: "accounts-data-root-not-writable",
    });

    // Error code 3: unsupported filesystem.
    const errNfs = await admin.call("/api/accounts/data-root", {
      path: join(nfsDir, "sub"),
    });
    expect(errNfs.status).toBe(400);
    expect(await errNfs.json()).toEqual({
      code: "accounts-data-root-unsupported",
    });

    // Valid new path under writable local parent (does not exist yet -> created 0700).
    const nextDataRoot = join(newDataRootParent, "members-v2");
    const setDrRes = await admin.call("/api/accounts/data-root", {
      path: nextDataRoot,
    });
    expect(setDrRes.status).toBe(200);
    const drUpdated = parseAccountsDataRoot(await setDrRes.json());
    expect(drUpdated.path).toBe(nextDataRoot);
    expect(drUpdated.supported).toBe(true);
    expect(drUpdated.total_bytes).toBeGreaterThan(0);

    // Verify new dir was created 0700 and config.toml preserved sibling [accounts] keys.
    const nextStat = await stat(nextDataRoot);
    expect(nextStat.isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(nextStat.mode & 0o777).toBe(0o700);
    }
    const persistedCfg = parseConfiguration(await readFile(configPath, "utf8"));
    expect(persistedCfg.accounts.data_root).toBe(nextDataRoot);
    expect(persistedCfg.accounts.default_agents_quota).toBe(500000);
    expect(persistedCfg.accounts.model_weights).toEqual({ "openai/test": 1.5 });

    // Create new member Bob -> lands under nextDataRoot, while Alice stays under oldDataRoot!
    const createBob = await admin.call("/api/accounts", {
      username: "bob",
      display_name: "Bob",
      role: "member",
      initial_password: "bob-initial-password",
    });
    expect(createBob.status).toBe(201);
    const bobId = ((await createBob.json()) as { account: { id: string } })
      .account.id;

    const db = new DatabaseSync(accountsDbPath(home), { readOnly: true });
    try {
      const aliceDb = db
        .prepare("SELECT library_home FROM accounts WHERE account_id = ?")
        .get(aliceId) as { library_home: string };
      const bobDb = db
        .prepare("SELECT library_home FROM accounts WHERE account_id = ?")
        .get(bobId) as { library_home: string };
      expect(aliceDb.library_home).toBe(join(oldDataRoot, aliceId));
      expect(bobDb.library_home).toBe(join(nextDataRoot, bobId));

      const auditRows = db
        .prepare(
          "SELECT actor_account_id, action, target_account_id, detail_json FROM account_audit WHERE action = 'accounts.set-data-root'",
        )
        .all() as Array<{
        actor_account_id: string | null;
        action: string;
        target_account_id: string | null;
        detail_json: string;
      }>;
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]!.actor_account_id).toBe(server.accountId);
      expect(auditRows[0]!.target_account_id).toBeNull();
      expect(JSON.parse(auditRows[0]!.detail_json)).toEqual({
        previous_path: oldDataRoot,
        path: nextDataRoot,
      });
    } finally {
      db.close();
    }
  }, 45_000);
});
