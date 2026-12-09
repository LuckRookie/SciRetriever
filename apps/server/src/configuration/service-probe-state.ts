import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseStrictJsonObject } from "@sciretriever/contracts";

const STATE_FILE = "service-probe-state.json";
const MAX_STATE_BYTES = 65_536;

export interface ServiceProbeRecord {
  readonly outcome: string;
  readonly tested_at: string;
}

export interface ServiceProbeState {
  readonly schema_version: 1;
  readonly models: Readonly<Record<string, ServiceProbeRecord>>;
  readonly parsing: ServiceProbeRecord | null;
}

const EMPTY_STATE: ServiceProbeState = Object.freeze({
  schema_version: 1,
  models: Object.freeze({}),
  parsing: null,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseProbeRecord(value: unknown): ServiceProbeRecord | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.outcome !== "string" ||
    value.outcome.length === 0 ||
    value.outcome.length > 64 ||
    typeof value.tested_at !== "string" ||
    value.tested_at.length === 0 ||
    value.tested_at.length > 64
  ) {
    return null;
  }
  return Object.freeze({
    outcome: value.outcome,
    tested_at: value.tested_at,
  });
}

function ownerOnlyFile(mode: number, uid: number): boolean {
  return (
    process.platform === "win32" ||
    (typeof process.getuid === "function" &&
      uid === process.getuid() &&
      (mode & 0o777) === 0o600)
  );
}

function ownerOnlyDir(mode: number, uid: number): boolean {
  return (
    process.platform === "win32" ||
    (typeof process.getuid === "function" &&
      uid === process.getuid() &&
      (mode & 0o077) === 0)
  );
}

/**
 * Read admin's most recent model & parsing connection probe results from
 * `<systemHome>/.sciretriever/service-probe-state.json`.
 * Contains no secrets or endpoints; missing/corrupt files safely yield empty state.
 */
export async function readServiceProbeState(
  systemHome: string,
): Promise<ServiceProbeState> {
  const root = resolve(systemHome);
  const dirPath = join(root, ".sciretriever");
  const filePath = join(dirPath, STATE_FILE);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const dirStat = await lstat(dirPath);
    if (
      !dirStat.isDirectory() ||
      dirStat.isSymbolicLink() ||
      !ownerOnlyDir(dirStat.mode, dirStat.uid)
    ) {
      return EMPTY_STATE;
    }
    file = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const st = await file.stat();
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      !ownerOnlyFile(st.mode, st.uid) ||
      st.size === 0 ||
      st.size > MAX_STATE_BYTES
    ) {
      return EMPTY_STATE;
    }
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await file.read(buf, 0, st.size, 0);
    if (bytesRead !== st.size) return EMPTY_STATE;
    const parsed = parseStrictJsonObject(buf);
    if (
      !isRecord(parsed) ||
      parsed.schema_version !== 1 ||
      !isRecord(parsed.models)
    ) {
      return EMPTY_STATE;
    }
    const models: Record<string, ServiceProbeRecord> = {};
    for (const [ref, entry] of Object.entries(parsed.models)) {
      if (ref.length === 0 || ref.length > 641) continue;
      const rec = parseProbeRecord(entry);
      if (rec) models[ref] = rec;
    }
    const parsing =
      parsed.parsing === null || parsed.parsing === undefined
        ? null
        : parseProbeRecord(parsed.parsing);
    return Object.freeze({
      schema_version: 1,
      models: Object.freeze(models),
      parsing,
    });
  } catch {
    return EMPTY_STATE;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/**
 * Atomically persist admin's latest model and/or parsing probe outcomes (0600, temp + rename).
 * Never stores secrets, URLs, or model outputs.
 */
export async function recordServiceProbeResult(
  systemHome: string,
  update: {
    readonly models?: Readonly<Record<string, ServiceProbeRecord>>;
    readonly parsing?: ServiceProbeRecord;
  },
): Promise<void> {
  const root = resolve(systemHome);
  const dirPath = join(root, ".sciretriever");
  const targetPath = join(dirPath, STATE_FILE);
  const current = await readServiceProbeState(root);
  const nextModels: Record<string, ServiceProbeRecord> = {
    ...current.models,
    ...(update.models ?? {}),
  };
  const next: ServiceProbeState = {
    schema_version: 1,
    models: nextModels,
    parsing: update.parsing ?? current.parsing,
  };
  const bytes = new TextEncoder().encode(`${JSON.stringify(next)}\n`);
  if (bytes.byteLength > MAX_STATE_BYTES) return;

  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  let directory: Awaited<ReturnType<typeof open>> | undefined;
  let tempPath: string | undefined;
  try {
    directory = await open(
      dirPath,
      fsConstants.O_RDONLY |
        (fsConstants.O_DIRECTORY ?? 0) |
        (fsConstants.O_NOFOLLOW ?? 0),
    );
    const dirStat = await directory.stat();
    if (!dirStat.isDirectory() || !ownerOnlyDir(dirStat.mode, dirStat.uid)) {
      return;
    }
    const existing = await lstat(targetPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (
      existing &&
      (!existing.isFile() ||
        existing.isSymbolicLink() ||
        existing.nlink !== 1 ||
        !ownerOnlyFile(existing.mode, existing.uid))
    ) {
      return;
    }
    tempPath = join(dirPath, `.service-probe-${randomUUID()}.tmp`);
    const staged = await open(
      tempPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await staged.write(bytes);
      await staged.sync();
    } finally {
      await staged.close();
    }
    await rename(tempPath, targetPath);
    tempPath = undefined;
    await directory.sync();
  } catch {
    // Non-fatal probe metadata cache.
  } finally {
    if (tempPath) await unlink(tempPath).catch(() => undefined);
    await directory?.close().catch(() => undefined);
  }
}
