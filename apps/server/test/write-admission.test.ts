import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  symlink,
  link,
} from "node:fs/promises";
import { watch } from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { AsyncResource } from "node:async_hooks";
import { expect, it } from "vitest";
import { reclamationFixture as setup } from "./reclamation-fixture.js";
import { createApplication } from "../src/bootstrap/application.js";
import {
  acquireCatalogWriteLock,
  acquireRestartLock,
  CatalogWriteAdmission,
} from "../src/storage/write-admission.js";
async function probe(path: string) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
const catalog = process.argv[1];
const hash = createHash("sha256").update(catalog).digest("hex");
const sidecar = join(dirname(catalog), ".sciretriever-locks", "catalog-" + hash + ".lock");
const handle = await open(sidecar, constants.O_RDWR | constants.O_NOFOLLOW);
const child = spawn("/usr/bin/flock", ["--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"], { stdio: ["ignore", "ignore", "ignore", handle.fd], env: { PATH: "/usr/bin:/bin" } });
const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
await handle.close();
console.log(code === 0 ? "acquired" : code === 75 ? "conflict" : "error");`,
      path,
    ],
    { env: { PATH: "/usr/bin:/bin" } },
  );
  return stdout.trim();
}
it("holds an OS lock after flock exits and shares the exact sidecar contract across Node processes", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-lock-")),
    path = join(home, "catalog.sqlite");
  let lock: Awaited<ReturnType<typeof acquireCatalogWriteLock>> | undefined;
  try {
    lock = await acquireCatalogWriteLock(path);
    await expect(acquireCatalogWriteLock(path)).rejects.toMatchObject({
      code: "write-admission-conflict",
    });
    expect(await probe(path)).toBe("conflict");
    await lock.release();
    await lock.release();
    lock = undefined;
    expect(await probe(path)).toBe("acquired");
    lock = await acquireCatalogWriteLock(path);
  } finally {
    await lock?.release();
    await rm(home, { recursive: true, force: true });
  }
});
it("serializes sibling operations, allows scoped nesting, and rejects an escaped asynchronous context", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-lock-"));
  const admission = new CatalogWriteAdmission(join(home, "catalog.sqlite"));
  let release: () => void = () => {},
    started: () => void = () => {},
    escaped: () => Promise<void> = async () => {};
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const entered = new Promise<void>((r) => {
    started = r;
  });
  const events: string[] = [];
  let late: Promise<unknown> = Promise.resolve();
  try {
    const first = admission.run(async () => {
      events.push("first");
      await admission.run(async () => {
        events.push("nested");
      });
      late = new Promise<void>((resolve, reject) => {
        escaped = AsyncResource.bind(async () => {
          try {
            await admission.run(async () => {});
            resolve();
          } catch (e) {
            reject(e);
          }
        });
      });
      started();
      await waiting;
      events.push("first-end");
    });
    await entered;
    const second = admission.run(async () => {
      events.push("second");
    });
    expect(events).toEqual(["first", "nested"]);
    release();
    await first;
    await second;
    expect(events).toEqual(["first", "nested", "first-end", "second"]);
    const expired = expect(late).rejects.toMatchObject({
      code: "write-admission-expired",
    });
    await escaped();
    await expired;
    await admission.run(async () => {});
    await admission.close();
    await expect(admission.run(async () => {})).rejects.toMatchObject({
      code: "write-admission-closed",
    });
  } finally {
    release();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});
function childWriter(
  catalog: string,
  mode: "series" | "hold" | "legacy" | "backfill",
) {
  const child = spawn(
    process.execPath,
    [
      "--experimental-transform-types",
      "--input-type=module",
      "--eval",
      `import { appendFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
const [module, catalog, mode] = process.argv.slice(1);
const { acquireCatalogWriteLock, CatalogWriteAdmission } = await import(module);
const writes = new CatalogWriteAdmission(catalog, { waitMs: 10000 });
const hold = async () => {
  const release = once(process, "message");
  process.send("held");
  await release;
};
if (mode === "legacy") {
  const lock = await acquireCatalogWriteLock(catalog);
  try { await hold(); }
  finally { await lock.release(); }
} else if (mode === "hold") {
  await writes.run(hold);
} else if (mode === "series") {
  for (let i = 0; i < 12; i++) {
    const started = performance.now();
    await writes.run(async () => {
      await appendFile(catalog + ".turns", "remote:" + (performance.now() - started) + "\\n");
      await delay(25);
    });
  }
} else {
  let more = true;
  process.once("message", () => (more = false));
  await writes.runBackfill(async () => {
    const start = performance.now();
    await delay(15);
    await appendFile(catalog + ".turns", "backfill:" + (performance.now() - start) + "\\n");
    return more;
  });
}
await writes.close();
process.disconnect();`,
      new URL("../src/storage/write-admission.ts", import.meta.url).href,
      catalog,
      mode,
    ],
    {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { PATH: "/usr/bin:/bin" },
    },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const messages: unknown[] = [];
  child.on("message", (message) => messages.push(message));
  const exit = once(child, "exit");
  return {
    child,
    exit,
    messages,
    async finish() {
      await expect(exit, stderr).resolves.toEqual([0, null]);
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await exit;
    },
  };
}

function queueDirectory(home: string, catalog: string) {
  const hash = createHash("sha256").update(catalog).digest("hex");
  return join(home, ".sciretriever-locks", `catalog-${hash}.queue`);
}

async function queuedTickets(home: string, catalog: string) {
  const names = await readdir(queueDirectory(home, catalog)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    },
  );
  return names.filter((name) => /^\d+-/u.test(name));
}

async function watchTickets(home: string, catalog: string) {
  const directory = queueDirectory(home, catalog);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const seen = new Set<string>();
  const watcher = watch(directory, { persistent: false }, (_, name) => {
    if (name) seen.add(name);
  });
  return {
    async tickets() {
      // The marker follows admissions in the directory event stream. A
      // snapshot alone would miss tickets removed on claim before the write.
      const marker = "fixture-watch-marker";
      await writeFile(join(directory, marker), "");
      await expect.poll(() => seen.has(marker), { timeout: 20_000 }).toBe(true);
      return [...seen].filter((name) => /^\d+-/u.test(name));
    },
    close: () => watcher.close(),
  };
}

it("takes the catalog flock without publishing a ticket when there are no waiters", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  const observed = await watchTickets(home, catalog);
  try {
    await admission.run(async () => {
      expect(admission.hasQueuedWrites).toBe(false);
      expect(await probe(catalog)).toBe("conflict");
    });
    expect(await observed.tickets()).toEqual([]);
  } finally {
    observed.close();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("publishes tickets for local heads that still have callers behind them", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  const observed = await watchTickets(home, catalog);
  const turns: number[] = [];
  try {
    await Promise.all(
      [1, 2, 3].map((turn) =>
        admission.run(async () => {
          turns.push(turn);
        }),
      ),
    );
    expect(turns).toEqual([1, 2, 3]);
    expect(await observed.tickets()).toHaveLength(2);
    expect(await queuedTickets(home, catalog)).toEqual([]);
  } finally {
    observed.close();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("hands off from a ticketless holder to a registered remote writer before later callers", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  const observed = await watchTickets(home, catalog);
  let release!: () => void, started!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const initial = admission.run(async () => {
    started();
    await held;
  });
  let remote: ReturnType<typeof childWriter> | undefined;
  try {
    await Promise.race([entered, initial]);
    expect(await observed.tickets()).toEqual([]);
    expect(admission.hasQueuedWrites).toBe(false);
    remote = childWriter(catalog, "series");
    await expect
      .poll(() => admission.hasQueuedWrites, { timeout: 20_000 })
      .toBe(true);
    const local = (async () => {
      for (let i = 0; i < 12; i++) {
        const start = performance.now();
        await admission.run(async () => {
          await appendFile(
            catalog + ".turns",
            `local:${performance.now() - start}\n`,
          );
          await delay(25);
        });
      }
    })();
    expect(admission.hasQueuedForegroundWrites(false)).toBe(true);
    expect(await queuedTickets(home, catalog)).toEqual([
      expect.stringContaining(`-foreground-${remote.child.pid}-`),
    ]);
    release();
    await initial;
    await local;
    await remote.finish();
    const turns = (await readFile(catalog + ".turns", "utf8"))
      .trim()
      .split("\n");
    expect(turns).toHaveLength(24);
    expect(turns[0]).toMatch(/^remote:/u);
    expect(turns[1]).toMatch(/^local:/u);
    expect(
      Math.max(...turns.map((turn) => Number(turn.split(":")[1]))),
    ).toBeLessThanOrEqual(1_000);
    expect(await queuedTickets(home, catalog)).toEqual([]);
  } finally {
    release();
    observed.close();
    await remote?.close();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("cancels a local waiter before it registers a ticket", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 1_000 });
  let held!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    held = resolve;
  });
  const finishing = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = admission.run(async () => {
    held();
    await finishing;
  });
  try {
    await Promise.race([entered, first]);
    const cancel = new AbortController();
    const cancelled = expect(
      admission.run(async () => "unexpected", cancel.signal),
    ).rejects.toMatchObject({ code: "write-admission-cancelled" });
    expect(admission.hasQueuedForegroundWrites(false)).toBe(true);
    expect(await queuedTickets(home, catalog)).toEqual([]);
    cancel.abort();
    await cancelled;
    expect(admission.hasQueuedForegroundWrites(false)).toBe(false);
    expect(await queuedTickets(home, catalog)).toEqual([]);
    const next = admission.run(async () => "next");
    release();
    await first;
    await expect(next).resolves.toBe("next");
  } finally {
    release();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("commits a local burst in order when its total wait exceeds the deadline", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const waitMs = 1_000;
  const admission = new CatalogWriteAdmission(catalog, { waitMs });
  const sequence = Array.from({ length: 128 }, (_, index) => index);
  try {
    const writes = sequence.map((index) =>
      admission.run(async () => {
        if (index === 0) await delay(waitMs + 50);
        await appendFile(catalog + ".turns", `${index}\n`);
      }),
    );
    await Promise.all(writes);
    expect(await readFile(catalog + ".turns", "utf8")).toBe(
      sequence.join("\n") + "\n",
    );
    expect(await queuedTickets(home, catalog)).toEqual([]);
  } finally {
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("gives each local head ten seconds when a remote process holds the lock", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const waitMs = 10_000;
  const admission = new CatalogWriteAdmission(catalog, { waitMs });
  const remote = childWriter(catalog, "legacy");
  try {
    await expect
      .poll(() => remote.messages, { timeout: 20_000 })
      .toEqual(["held"]);
    const submit = () =>
      admission
        .run(async () => "admitted")
        .then(
          (result) => ({ at: performance.now(), result }),
          (error: unknown) => ({ at: performance.now(), error }),
        );
    const started = performance.now();
    const first = submit();
    const second = submit();
    const third = submit();
    for (const waiter of [first, second]) {
      await expect
        .poll(async () => (await queuedTickets(home, catalog)).length, {
          timeout: 20_000,
        })
        .toBe(1);
      const result = await waiter;
      expect(result).toMatchObject({
        error: { code: "write-admission-conflict" },
      });
    }
    const one = await first;
    const two = await second;
    for (const elapsed of [one.at - started, two.at - one.at]) {
      expect(elapsed).toBeGreaterThanOrEqual(waitMs - 50);
      expect(elapsed).toBeLessThan(waitMs + 2_000);
    }
    remote.child.send("release");
    await remote.finish();
    expect(await third).toMatchObject({ result: "admitted" });
    expect(await queuedTickets(home, catalog)).toEqual([]);
  } finally {
    await remote.close();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

it("reaps a dead waiter and automatically releases a crashed holder", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  let localLock:
    | Awaited<ReturnType<typeof acquireCatalogWriteLock>>
    | undefined;
  let remote: ReturnType<typeof childWriter> | undefined;
  try {
    localLock = await acquireCatalogWriteLock(catalog);
    remote = childWriter(catalog, "hold");
    await expect
      .poll(async () => (await queuedTickets(home, catalog)).length, {
        timeout: 20_000,
      })
      .toBe(1);
    await remote.close();
    await localLock.release();
    await expect(admission.run(async () => "after dead waiter")).resolves.toBe(
      "after dead waiter",
    );
    expect(await queuedTickets(home, catalog)).toEqual([]);

    remote = childWriter(catalog, "hold");
    const holder = remote;
    await expect
      .poll(() => holder.messages, { timeout: 20_000 })
      .toEqual(["held"]);
    const next = admission.run(async () => performance.now());
    await expect
      .poll(async () => (await queuedTickets(home, catalog)).length, {
        timeout: 20_000,
      })
      .toBe(1);
    const killedAt = performance.now();
    await remote.close();
    expect((await next) - killedAt).toBeLessThanOrEqual(1_000);
    expect(await queuedTickets(home, catalog)).toEqual([]);
  } finally {
    await remote?.close();
    await localLock?.release();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("shares the original flock with an unqueued writer and removes a cancelled ticket", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  const deadline = new CatalogWriteAdmission(catalog, { waitMs: 100 });
  const legacy = childWriter(catalog, "legacy");
  try {
    await expect
      .poll(() => legacy.messages, { timeout: 20_000 })
      .toEqual(["held"]);
    await expect(deadline.run(async () => "unexpected")).rejects.toMatchObject({
      code: "write-admission-conflict",
    });
    expect(await queuedTickets(home, catalog)).toEqual([]);
    const cancel = new AbortController();
    const cancelled = admission.run(async () => {
      throw new Error("cancelled writer was admitted");
    }, cancel.signal);
    const rejected = expect(cancelled).rejects.toMatchObject({
      code: "write-admission-cancelled",
    });
    await expect
      .poll(async () => (await queuedTickets(home, catalog)).length, {
        timeout: 20_000,
      })
      .toBe(1);
    cancel.abort();
    await rejected;
    expect(await queuedTickets(home, catalog)).toEqual([]);
    const writing = admission.run(async () => {
      expect(await probe(catalog)).toBe("conflict");
      return "new writer";
    });
    await expect
      .poll(async () => (await queuedTickets(home, catalog)).length, {
        timeout: 20_000,
      })
      .toBe(1);
    legacy.child.send("release");
    await legacy.finish();
    await expect(writing).resolves.toBe("new writer");
    expect(await probe(catalog)).toBe("acquired");
  } finally {
    await legacy.close();
    await deadline.close();
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("reserves at least one fifth of held time for backfill despite continuously queued writes", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  const backfill = childWriter(catalog, "backfill");
  let stopped = false;
  const foreground = async () => {
    while (!stopped) {
      await admission.run(async () => {
        const start = performance.now();
        await delay(90);
        await appendFile(
          catalog + ".turns",
          `foreground:${performance.now() - start}\n`,
        );
      });
    }
  };
  const writers = Promise.all([foreground(), foreground()]);
  void writers.catch(() => {});
  const isBackfill = (turn: string) => turn.startsWith("backfill:");
  const contended = async () => {
    const turns = (await readFile(catalog + ".turns", "utf8").catch(() => ""))
      .trim()
      .split("\n");
    return turns.slice(
      turns.findIndex(isBackfill),
      turns.map(isBackfill).lastIndexOf(true) + 1,
    );
  };
  const held = (rows: readonly string[]) =>
    rows.reduce((sum, row) => sum + Number(row.split(":")[1]), 0);
  try {
    // Contention lasts past one whole share window of held time, however
    // much of the wall clock a loaded runner spends between turns.
    await expect
      .poll(async () => held(await contended()), { timeout: 20_000 })
      .toBeGreaterThan(2_000);
    backfill.child.send("stop");
    await backfill.finish();
    stopped = true;
    await writers;
    const rows = await contended();
    expect(held(rows.filter(isBackfill)) / held(rows)).toBeGreaterThanOrEqual(
      0.2,
    );
    expect(await queuedTickets(home, catalog)).toEqual([]);
  } finally {
    stopped = true;
    await backfill.close();
    await writers.catch(() => {});
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("yields to a queued foreground write before backfill takes its next batch once the floor is met", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  const order: string[] = [];
  let foregroundStarted: Promise<void> | undefined;
  let batches = 0;
  try {
    await admission.runBackfill(async () => {
      batches++;
      order.push(`backfill-${batches}`);
      if (batches === 1) {
        // Queue a foreground write while batch 1 holds for > 50 ms so the 1/5
        // share floor (held + 200 ms allowance) is satisfied on release.
        foregroundStarted = admission.run(async () => {
          order.push("foreground");
        });
        await delay(65);
        return true;
      }
      return false;
    });
    await foregroundStarted;
    expect(order).toEqual(["backfill-1", "foreground", "backfill-2"]);
    expect(await queuedTickets(home, catalog)).toEqual([]);
  } finally {
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("clears the share window when foreground writing has no backfill waiting", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-queue-"));
  const catalog = join(home, "catalog.sqlite");
  const admission = new CatalogWriteAdmission(catalog, { waitMs: 10_000 });
  const share = join(queueDirectory(home, catalog), "share.json");
  try {
    await admission.runBackfill(async () => false);
    await expect(readFile(share, "utf8")).resolves.toContain("backfill_ms");
    await admission.run(async () => {});
    await expect(readFile(share)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await admission.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("rejects corrupt markers, linked catalogs and linked lock files without modifying their bytes", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-lock-")),
    path = join(home, "catalog.sqlite");
  const hash = createHash("sha256").update(path).digest("hex"),
    sidecar = join(home, ".sciretriever-locks", `catalog-${hash}.lock`);
  try {
    const lock = await acquireCatalogWriteLock(path);
    await lock.release();
    await writeFile(sidecar, "wrong-marker");
    await expect(acquireCatalogWriteLock(path)).rejects.toMatchObject({
      code: "write-admission-security",
    });
    await rm(sidecar);
    await writeFile(join(home, "other"), "fixture");
    await symlink(join(home, "other"), sidecar);
    await expect(acquireCatalogWriteLock(path)).rejects.toMatchObject({
      code: "write-admission-security",
    });
    await rm(sidecar);
    await link(join(home, "other"), sidecar);
    await expect(acquireCatalogWriteLock(path)).rejects.toMatchObject({
      code: "write-admission-security",
    });
    await rm(sidecar);
    await symlink(join(home, "other"), path);
    await expect(acquireCatalogWriteLock(path)).rejects.toMatchObject({
      code: "write-admission-security",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it("releases a subprocess-held admission on process death without stale lock-directory cleanup", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-write-lock-")),
    path = join(home, "catalog.sqlite");
  const hash = createHash("sha256").update(path).digest("hex");
  const sidecar = join(home, ".sciretriever-locks", `catalog-${hash}.lock`);
  const initialized = await acquireCatalogWriteLock(path);
  await initialized.release();
  const child = spawn(
    "/usr/bin/flock",
    [
      "--exclusive",
      "--nonblock",
      sidecar,
      "/bin/sh",
      "-c",
      "echo locked; cat >/dev/null",
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin" },
    },
  );
  const closed = new Promise<void>((r) => child.once("close", () => r()));
  child.stderr.resume();
  try {
    await new Promise<void>((r, j) => {
      child.stdout.once("data", () => r());
      child.once("error", j);
      child.once("exit", () =>
        j(new Error("fixture exited before acquisition")),
      );
    });
    await expect(acquireCatalogWriteLock(path)).rejects.toMatchObject({
      code: "write-admission-conflict",
    });
    child.kill("SIGKILL");
    await closed;
    const lock = await acquireCatalogWriteLock(path);
    await lock.release();
  } finally {
    child.kill("SIGKILL");
    await closed;
    await rm(home, { recursive: true, force: true });
  }
});
it("keeps file publication and registration in one admission before a queued maintenance read", async () => {
  const env = await setup();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
      enter = r;
    }),
    hold = new Promise<void>((r) => {
      release = r;
    });
  try {
    const publishing = env.app.files.withWrite(async () => {
      await expect(
        acquireCatalogWriteLock(join(env.home, "catalog.sqlite")),
      ).rejects.toMatchObject({ code: "write-admission-conflict" });
      const bytes = await env.app.files.read(
          env.primary.path,
          env.primary.size_bytes,
        ),
        stage = await env.app.files.stage();
      await stage.write(bytes);
      await env.app.files.publish(stage, env.primary.path);
      enter();
      await hold;
      await env.app.database.putAsset(env.primary);
    });
    await Promise.race([entered, publishing]);
    let maintenanceRan = false;
    const maintenance = env.app.writes.run(async () => {
      maintenanceRan = true;
      expect(await env.app.database.locateArtifact(env.primary)).not.toBeNull();
    });
    expect(maintenanceRan).toBe(false);
    release();
    await publishing;
    await maintenance;
    expect(maintenanceRan).toBe(true);
  } finally {
    release();
    await env.close();
  }
});
it("application shutdown waits for an admitted file registration to commit", async () => {
  const env = await setup();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
      enter = r;
    }),
    hold = new Promise<void>((r) => {
      release = r;
    });
  let reopened: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    const publishing = env.app.files.withWrite(async () => {
      enter();
      await hold;
      await env.app.database.putAsset(env.primary);
    });
    await entered;
    const closing = env.app.close();
    await Promise.resolve();
    release();
    await publishing;
    await closing;
    reopened = await createApplication(env.home);
    expect(await reopened.database.getAsset(env.primary.asset_id)).toEqual(
      env.primary,
    );
  } finally {
    release();
    await reopened?.close();
    await env.close();
  }
});

it("lets work that shares a new library's lock start at once together", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-shared-first-"));
  try {
    for (let round = 0; round < 40; round++) {
      const identity = join(home, `runtime-${round}`),
        locks = await Promise.all(
          // One after another, so that some come while the first makes the file.
          Array.from({ length: 12 }, async (_, i) => {
            await delay(i * 1.5);
            return acquireRestartLock(identity, "intent", "shared");
          }),
        );
      if (!round)
        await expect(
          acquireRestartLock(identity, "intent", "exclusive"),
        ).rejects.toMatchObject({ code: "write-admission-conflict" });
      for (const lock of locks) await lock.release();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
