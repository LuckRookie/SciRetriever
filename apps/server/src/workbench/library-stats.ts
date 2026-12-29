import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  parseUtcTimestamp,
  type AccountLibraryStats,
} from "@sciretriever/contracts";
import type { OrdinaryConfiguration } from "../configuration/index.js";
import { agentFramesDirectory } from "../application/browser-steps.js";
import { createLogger } from "../logging/index.js";

const log = createLogger("web.portal.stats");

/** Cache file under `<home>/.sciretriever/` (technical 10-accounts.md §12.1). */
export const ACCOUNTS_LIBRARY_STATS_FILE = "accounts-library-stats.json";

/** Minimum interval between automatic disk re-measurements for the same library (6 hours). */
export const LIBRARY_DISK_MEASURE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Entries processed per batch before yielding the event loop during disk walks. */
export const LIBRARY_DISK_MEASURE_BATCH_SIZE = 64;

export interface PersistedAccountLibraryStats {
  readonly literatures: number | null;
  readonly literatures_at: string | null;
  readonly disk_bytes: number | null;
  readonly disk_at: string | null;
}

export function accountsLibraryStatsPath(home: string): string {
  return join(resolve(home), ".sciretriever", ACCOUNTS_LIBRARY_STATS_FILE);
}

/**
 * Resolve the filesystem paths counted for an account's library disk usage
 * (technical 10-accounts.md §12.1).
 *
 * - Primary admin (`library_home === systemHome`): only the configured catalog
 *   files (`catalog.sqlite` and its WAL/SHM/journal sidecars), the pictures of
 *   browser steps beside it (`agent-frames`) and `artifact_root`,
 *   never the user's whole home directory or `~/.sciretriever/accounts`.
 * - Members and newly created admins: their own `library_home` directory.
 */
export function resolveAccountDiskRoots(
  account: { readonly library_home: string },
  systemHome: string,
  systemConfig: OrdinaryConfiguration,
): readonly string[] {
  const libHome = resolve(account.library_home);
  const sysHome = resolve(systemHome);
  if (libHome !== sysHome) {
    return [libHome];
  }
  const defaultRoot = join(sysHome, ".sciretriever");
  const catalogPath = resolve(
    systemConfig.paths.catalog_path ?? join(defaultRoot, "catalog.sqlite"),
  );
  const artifactRoot = resolve(
    systemConfig.paths.artifact_root ?? join(defaultRoot, "artifacts"),
  );
  return [
    catalogPath,
    `${catalogPath}-wal`,
    `${catalogPath}-shm`,
    `${catalogPath}-journal`,
    agentFramesDirectory(catalogPath),
    artifactRoot,
  ];
}

function yieldEventLoop(): Promise<void> {
  return new Promise<void>((done) => {
    setImmediate(done);
  });
}

function clampSafeBytes(value: bigint): number {
  if (value <= 0n) return 0;
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  return value >= max ? Number.MAX_SAFE_INTEGER : Number(value);
}

function isInsideDir(candidate: string, dir: string): boolean {
  if (candidate === dir) return true;
  const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  return candidate.startsWith(prefix);
}

export interface MeasureDiskUsageOptions {
  readonly signal?: AbortSignal;
  readonly batchSize?: number;
  /** Internal test seam: invoked whenever the walker yields the event loop between batches. */
  readonly onBatchYield?: () => void;
}

/**
 * Compute allocated disk bytes (`st_blocks * 512`) of all regular files under
 * `roots` without following symlinks and counting hard-linked inodes once.
 *
 * Streams directories via `opendir` and yields the event loop via `setImmediate`
 * every `batchSize` entries so directories with millions of files never block
 * HTTP/IPC requests or allocate unbounded entry arrays.
 */
export async function measureDiskUsage(
  roots: readonly string[],
  options: MeasureDiskUsageOptions = {},
): Promise<number> {
  const signal = options.signal;
  const batchSize = Math.max(
    1,
    Math.trunc(options.batchSize ?? LIBRARY_DISK_MEASURE_BATCH_SIZE),
  );
  const seenHardLinks = new Set<string>();
  const pendingDirs: string[] = [];
  const fileRoots: string[] = [];
  const dirRoots: string[] = [];
  const uniqueRoots = [...new Set(roots.map((r) => resolve(r)))];

  let totalBytes = 0n;
  let opsInBatch = 0;

  const maybeYield = async (): Promise<void> => {
    if (signal?.aborted) throw new Error("disk-measure-aborted");
    if (opsInBatch >= batchSize) {
      opsInBatch = 0;
      options.onBatchYield?.();
      await yieldEventLoop();
      if (signal?.aborted) throw new Error("disk-measure-aborted");
    }
  };

  const countRegularFile = (st: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly nlink: bigint;
    readonly blocks: bigint;
  }): void => {
    if (st.nlink > 1n) {
      const key = `${st.dev}:${st.ino}`;
      if (seenHardLinks.has(key)) return;
      seenHardLinks.add(key);
    }
    if (st.blocks > 0n) {
      totalBytes += st.blocks * 512n;
    }
  };

  // First classify roots with lstat so overlapping roots (e.g., catalog inside artifact_root)
  // are deduplicated before walking, and symlinks are never followed.
  for (const rootPath of uniqueRoots) {
    if (signal?.aborted) throw new Error("disk-measure-aborted");
    let st;
    try {
      st = await lstat(rootPath, { bigint: true });
    } catch {
      continue;
    }
    opsInBatch++;
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      dirRoots.push(rootPath);
    } else if (st.isFile()) {
      fileRoots.push(rootPath);
    }
    await maybeYield();
  }

  // Keep only non-overlapping top-level directory roots.
  dirRoots.sort((a, b) => a.length - b.length);
  const effectiveDirs: string[] = [];
  for (const dir of dirRoots) {
    if (effectiveDirs.some((parent) => isInsideDir(dir, parent))) continue;
    effectiveDirs.push(dir);
    pendingDirs.push(dir);
  }

  // Count standalone file roots that are not already covered by a directory root.
  for (const filePath of fileRoots) {
    if (effectiveDirs.some((parent) => isInsideDir(filePath, parent))) continue;
    if (signal?.aborted) throw new Error("disk-measure-aborted");
    try {
      const st = await lstat(filePath, { bigint: true });
      opsInBatch++;
      if (!st.isSymbolicLink() && st.isFile()) {
        countRegularFile(st);
      }
    } catch {
      // File may have vanished concurrently; skip.
    }
    await maybeYield();
  }

  // Iterative DFS over pendingDirs using streaming opendir handles.
  while (pendingDirs.length > 0) {
    if (signal?.aborted) throw new Error("disk-measure-aborted");
    const currentDir = pendingDirs.pop()!;
    let dirHandle;
    try {
      dirHandle = await opendir(currentDir, { bufferSize: 128 });
    } catch {
      continue;
    }
    try {
      for (;;) {
        if (signal?.aborted) throw new Error("disk-measure-aborted");
        const entry = await dirHandle.read();
        if (entry === null) break;
        opsInBatch++;
        if (entry.isSymbolicLink()) {
          await maybeYield();
          continue;
        }
        const entryPath = join(currentDir, entry.name);
        try {
          const st = await lstat(entryPath, { bigint: true });
          if (st.isSymbolicLink()) {
            // Double-check against races or filesystems returning DT_UNKNOWN.
          } else if (st.isDirectory()) {
            pendingDirs.push(entryPath);
          } else if (st.isFile()) {
            countRegularFile(st);
          }
        } catch {
          // Ignore transient ENOENT / EACCES / ELOOP on individual entries.
        }
        await maybeYield();
      }
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
  }

  return clampSafeBytes(totalBytes);
}

function emptyPersisted(): PersistedAccountLibraryStats {
  return {
    literatures: null,
    literatures_at: null,
    disk_bytes: null,
    disk_at: null,
  };
}

function sanitizePersistedEntry(
  raw: unknown,
): PersistedAccountLibraryStats | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  let literatures: number | null = null;
  let literatures_at: string | null = null;
  if (
    typeof r.literatures === "number" &&
    Number.isSafeInteger(r.literatures) &&
    r.literatures >= 0 &&
    typeof r.literatures_at === "string"
  ) {
    try {
      literatures_at = parseUtcTimestamp(r.literatures_at);
      literatures = r.literatures;
    } catch {
      literatures = null;
      literatures_at = null;
    }
  }
  let disk_bytes: number | null = null;
  let disk_at: string | null = null;
  if (
    typeof r.disk_bytes === "number" &&
    Number.isSafeInteger(r.disk_bytes) &&
    r.disk_bytes >= 0 &&
    typeof r.disk_at === "string"
  ) {
    try {
      disk_at = parseUtcTimestamp(r.disk_at);
      disk_bytes = r.disk_bytes;
    } catch {
      disk_bytes = null;
      disk_at = null;
    }
  }
  return { literatures, literatures_at, disk_bytes, disk_at };
}

async function atomicWritePrivateJson(
  filePath: string,
  payload: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.${ACCOUNTS_LIBRARY_STATS_FILE}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export interface LibraryStatsServiceOptions {
  readonly home: string;
  readonly resolveRoots: (
    accountId: string,
  ) => Promise<readonly string[] | null>;
  readonly now?: () => Date;
  readonly minIntervalMs?: number;
  readonly batchSize?: number;
  /** Internal test seam: override disk walker (defaults to `measureDiskUsage`). */
  readonly measureDisk?: (
    roots: readonly string[],
    options: MeasureDiskUsageOptions,
  ) => Promise<number>;
  /** Internal test seam: observe event-loop batch yields. */
  readonly onBatchYield?: () => void;
}

/**
 * Portal-owned cache and background disk-usage measurer for all account
 * libraries (technical 10-accounts.md §12.1).
 *
 * Guarantees:
 * - Persists `{literatures, literatures_at, disk_bytes, disk_at}` per account
 *   to `~/.sciretriever/accounts-library-stats.json` (0600, atomic rename).
 * - Recovers cleanly if the cache file is missing or corrupted.
 * - Automatic background measurements run at most once every 6 hours per library.
 * - Globally measures at most ONE library at a time (FIFO queue, deduplicated).
 * - Explicit admin `requestMeasure(accountId)` forces a re-measurement through
 *   the same single-library queue; idempotent when already active or queued.
 */
export class LibraryStatsService {
  readonly cachePath: string;
  private readonly entries = new Map<string, PersistedAccountLibraryStats>();
  private readonly queue: string[] = [];
  private activeAccountId: string | null = null;
  private drainPromise: Promise<void> | null = null;
  private persistTail: Promise<void> = Promise.resolve();
  private readonly abortController = new AbortController();
  private closed = false;
  private readonly getNow: () => Date;
  private readonly minIntervalMs: number;
  private readonly measureFn: (
    roots: readonly string[],
    options: MeasureDiskUsageOptions,
  ) => Promise<number>;

  private constructor(private readonly options: LibraryStatsServiceOptions) {
    this.cachePath = accountsLibraryStatsPath(options.home);
    this.getNow = options.now ?? (() => new Date());
    this.minIntervalMs =
      options.minIntervalMs ?? LIBRARY_DISK_MEASURE_INTERVAL_MS;
    this.measureFn = options.measureDisk ?? measureDiskUsage;
  }

  static async open(
    options: LibraryStatsServiceOptions,
  ): Promise<LibraryStatsService> {
    const service = new LibraryStatsService(options);
    await service.loadFromDisk();
    return service;
  }

  private async loadFromDisk(): Promise<void> {
    this.entries.clear();
    try {
      const st = await lstat(this.cachePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        log.warn("accounts-library-stats-invalid", {
          reason: "not-a-regular-file",
        });
        return;
      }
      const raw = await readFile(this.cachePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        log.warn("accounts-library-stats-invalid", {
          reason: "not-a-json-object",
        });
        return;
      }
      for (const [accountId, value] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        if (!accountId.length) continue;
        const sanitized = sanitizePersistedEntry(value);
        if (sanitized) {
          this.entries.set(accountId, sanitized);
        }
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      log.warn("accounts-library-stats-corrupt", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private persist(): Promise<void> {
    const write = async () => {
      const snapshot: Record<string, PersistedAccountLibraryStats> = {};
      for (const [accountId, entry] of this.entries) {
        snapshot[accountId] = entry;
      }
      const body = `${JSON.stringify(snapshot, null, 2)}\n`;
      try {
        await atomicWritePrivateJson(this.cachePath, body);
      } catch (error: unknown) {
        log.warn("accounts-library-stats-persist-failed", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const next = this.persistTail.then(write, write);
    this.persistTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  isMeasuring(accountId: string): boolean {
    return this.activeAccountId === accountId || this.queue.includes(accountId);
  }

  getStats(accountId: string): AccountLibraryStats {
    const entry = this.entries.get(accountId) ?? emptyPersisted();
    return {
      literatures: entry.literatures,
      literatures_at: entry.literatures_at,
      disk_bytes: entry.disk_bytes,
      disk_at: entry.disk_at,
      measuring: this.isMeasuring(accountId),
    };
  }

  /** Record a fresh literature count reported by a library worker via IPC `library-stats`. */
  recordLiteratures(accountId: string, literatures: number): Promise<void> {
    if (this.closed || !Number.isSafeInteger(literatures) || literatures < 0) {
      return Promise.resolve();
    }
    const prev = this.entries.get(accountId) ?? emptyPersisted();
    this.entries.set(accountId, {
      ...prev,
      literatures,
      literatures_at: this.getNow().toISOString(),
    });
    return this.persist();
  }

  private isDiskDue(accountId: string): boolean {
    const entry = this.entries.get(accountId);
    if (!entry || entry.disk_at === null) return true;
    const measuredAtMs = Date.parse(entry.disk_at);
    if (!Number.isFinite(measuredAtMs)) return true;
    return this.getNow().getTime() - measuredAtMs >= this.minIntervalMs;
  }

  /** Schedule a background disk measurement only when missing or at least 6 hours old. */
  scheduleIfDue(accountId: string): boolean {
    if (this.closed) return false;
    if (this.isMeasuring(accountId)) return false;
    if (!this.isDiskDue(accountId)) return false;
    this.enqueue(accountId);
    return true;
  }

  scheduleAllDue(accountIds: readonly string[]): void {
    for (const accountId of accountIds) {
      this.scheduleIfDue(accountId);
    }
  }

  /**
   * Explicitly request disk re-measurement (`POST /api/accounts/<id>/measure-disk`).
   * Bypasses the 6-hour auto interval while still obeying the global single-library
   * queue; idempotent when already active or queued.
   */
  requestMeasure(accountId: string): AccountLibraryStats {
    if (!this.closed && !this.isMeasuring(accountId)) {
      this.enqueue(accountId);
    }
    return this.getStats(accountId);
  }

  private enqueue(accountId: string): void {
    this.queue.push(accountId);
    if (!this.drainPromise) {
      this.drainPromise = this.drainQueue().finally(() => {
        this.drainPromise = null;
        // Pick up any account queued right as the previous drain was exiting.
        if (!this.closed && this.queue.length > 0 && !this.drainPromise) {
          this.drainPromise = this.drainQueue().finally(() => {
            this.drainPromise = null;
          });
        }
      });
    }
  }

  private async drainQueue(): Promise<void> {
    while (!this.closed && this.queue.length > 0) {
      const accountId = this.queue.shift()!;
      this.activeAccountId = accountId;
      try {
        const roots = await this.options.resolveRoots(accountId);
        if (this.closed || !roots) continue;
        const diskBytes = await this.measureFn(roots, {
          signal: this.abortController.signal,
          ...(this.options.batchSize !== undefined
            ? { batchSize: this.options.batchSize }
            : {}),
          ...(this.options.onBatchYield
            ? { onBatchYield: this.options.onBatchYield }
            : {}),
        });
        if (this.closed) break;
        const prev = this.entries.get(accountId) ?? emptyPersisted();
        this.entries.set(accountId, {
          ...prev,
          disk_bytes: diskBytes,
          disk_at: this.getNow().toISOString(),
        });
        await this.persist();
      } catch (error: unknown) {
        if (
          !this.closed &&
          !(error instanceof Error && error.message === "disk-measure-aborted")
        ) {
          log.warn("accounts-library-disk-measure-failed", {
            account_id: accountId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        this.activeAccountId = null;
      }
    }
  }

  /** Remove a deleted account from the cache and pending queue. */
  removeAccount(accountId: string): void {
    const idx = this.queue.indexOf(accountId);
    if (idx >= 0) this.queue.splice(idx, 1);
    if (this.entries.delete(accountId) && !this.closed) void this.persist();
  }

  /** Wait until all currently queued measurements and cache writes finish. */
  async waitForIdle(): Promise<void> {
    while (this.drainPromise) {
      await this.drainPromise;
    }
    await this.persistTail;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.abortController.abort();
    await this.drainPromise?.catch(() => undefined);
    await this.persistTail.catch(() => undefined);
  }
}
