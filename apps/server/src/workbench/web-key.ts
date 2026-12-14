import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createLogger } from "../logging/index.js";
import {
  acquireCatalogWriteLock,
  WriteAdmissionError,
} from "../storage/write-admission.js";
import { accountsDbPath } from "./account-store.js";

export const WEB_KEY_FILE = "web-key";
const MAX_KEY_FILE_BYTES = 2048;
const AUTO_KEY_RE = /^[A-Za-z0-9_-]{43}$/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/u;
const log = createLogger("workbench.web-key");

export function webKeyPath(home: string): string {
  return join(resolve(home), ".sciretriever", WEB_KEY_FILE);
}

export class HomeInUseError extends Error {
  readonly code = "home-in-use" as const;
  constructor(readonly home: string) {
    super(`Another SciRetriever instance is already using home ${home}.`);
    this.name = "HomeInUseError";
  }
}

export type HomeLock = Awaited<ReturnType<typeof acquireCatalogWriteLock>>;

export async function acquireHomeLock(home: string): Promise<HomeLock> {
  const dbPath = accountsDbPath(home);
  await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  try {
    return await acquireCatalogWriteLock(dbPath);
  } catch (error) {
    if (
      error instanceof WriteAdmissionError &&
      error.code === "write-admission-conflict"
    )
      throw new HomeInUseError(resolve(home));
    throw error;
  }
}

export class WebKeyFileError extends Error {
  readonly code = "web-key-file-invalid" as const;
  constructor(
    readonly keyFile: string,
    readonly reason: string,
  ) {
    super(
      `Web key file ${keyFile} is invalid (${reason}); remove it and restart the service.`,
    );
    this.name = "WebKeyFileError";
  }
}

export function findWebKeyFileError(
  error: unknown,
): WebKeyFileError | undefined {
  if (error instanceof WebKeyFileError) return error;
  if (error instanceof AggregateError) {
    for (const item of error.errors) {
      const found = findWebKeyFileError(item);
      if (found) return found;
    }
  }
  return undefined;
}

export function isValidWebKey(value: string): boolean {
  if (typeof value !== "string" || !value.length) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  if (AUTO_KEY_RE.test(value)) return true;
  return value.trim().length >= 12 && Buffer.byteLength(value, "utf8") <= 1024;
}

export interface ResolvedWebKey {
  readonly key: string;
  readonly keyFile: string;
  readonly generated: boolean;
}

async function writeKeyFileAtomic(keyFile: string, key: string): Promise<void> {
  const dir = dirname(keyFile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.web-key-${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      tempPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    if (process.platform !== "win32") await handle.chmod(0o600);
    await handle.writeFile(Buffer.from(key, "utf8"));
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, keyFile);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    if (error instanceof WebKeyFileError) throw error;
    throw new WebKeyFileError(keyFile, "write-failed");
  }
}

/**
 * Resolve the Web login/Bearer key backed by `<home>/.sciretriever/web-key` (ADR 0077).
 *
 * - Rejects symlinks, non-regular files, hard-linked files, empty files, or invalid content.
 * - Tightens permissions wider than 0600 and logs a warning.
 * - If `configuredPassword` is provided, uses it and overwrites `web-key` when content differs.
 * - Otherwise reuses the existing key file, or generates a 256-bit Base64url key (43 chars) on first run.
 */
export async function resolveWebKeyFile(
  home: string,
  configuredPassword?: string,
): Promise<ResolvedWebKey> {
  const keyFile = webKeyPath(home);
  let existingRaw: Buffer | undefined;
  let exists = false;

  try {
    const lst = await lstat(keyFile);
    exists = true;
    if (lst.isSymbolicLink()) throw new WebKeyFileError(keyFile, "symlink");
    if (!lst.isFile()) throw new WebKeyFileError(keyFile, "not-regular-file");
    if (process.platform !== "win32" && lst.nlink !== 1)
      throw new WebKeyFileError(keyFile, "hard-linked");
  } catch (error: unknown) {
    if (error instanceof WebKeyFileError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new WebKeyFileError(keyFile, "unreadable");
  }

  if (exists) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        keyFile,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      const st = await handle.stat();
      if (!st.isFile()) throw new WebKeyFileError(keyFile, "not-regular-file");
      if (process.platform !== "win32" && st.nlink !== 1)
        throw new WebKeyFileError(keyFile, "hard-linked");
      if (process.platform !== "win32" && (st.mode & 0o177) !== 0) {
        await handle.chmod(0o600);
        log.warn(`Tightened permissions on web-key to 0600 (${keyFile})`);
      }
      if (st.size <= MAX_KEY_FILE_BYTES) {
        existingRaw = await handle.readFile();
      } else if (configuredPassword === undefined) {
        throw new WebKeyFileError(keyFile, "invalid-content");
      }
    } catch (error: unknown) {
      if (error instanceof WebKeyFileError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ELOOP")
        throw new WebKeyFileError(keyFile, "symlink");
      throw new WebKeyFileError(keyFile, "unreadable");
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  if (configuredPassword !== undefined) {
    const targetBytes = Buffer.from(configuredPassword, "utf8");
    if (!exists || !existingRaw || !existingRaw.equals(targetBytes))
      await writeKeyFileAtomic(keyFile, configuredPassword);
    return { key: configuredPassword, keyFile, generated: false };
  }

  if (exists && existingRaw !== undefined) {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(existingRaw);
    } catch {
      throw new WebKeyFileError(keyFile, "invalid-content");
    }
    if (text.endsWith("\r\n")) text = text.slice(0, -2);
    else if (text.endsWith("\n")) text = text.slice(0, -1);
    if (!text.length) throw new WebKeyFileError(keyFile, "empty");
    if (!isValidWebKey(text))
      throw new WebKeyFileError(keyFile, "invalid-content");
    return { key: text, keyFile, generated: false };
  }

  const generatedKey = randomBytes(32).toString("base64url");
  await writeKeyFileAtomic(keyFile, generatedKey);
  return { key: generatedKey, keyFile, generated: true };
}
