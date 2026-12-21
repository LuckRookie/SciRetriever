import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

let ownedDir: string | null = null;
let ownedCount = 0;

function makeRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ownedCount--;
    if (ownedCount === 0) {
      if (process.env.SQLITE_TMPDIR === ownedDir)
        delete process.env.SQLITE_TMPDIR;
      ownedDir = null;
    }
  };
}

/**
 * Configure process-wide `SQLITE_TMPDIR` to `<libraryDir>/tmp` (mode `0o700`)
 * for a library process so C-level SQLite temporary/spill files (`etilqs_*`
 * from `GROUP BY`, `CREATE INDEX`, `ORDER BY`) stay within the library's
 * storage quota instead of `/var/tmp`.
 *
 * - Never overwrites an operator-provided `SQLITE_TMPDIR`.
 * - Ignores non-filesystem paths (e.g. `":memory:"`).
 * - Releases only when the last in-process handle that installed it closes.
 */
export function acquireProcessSqliteTempDir(
  catalogPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly dir: string | null; readonly release: () => void } {
  const noop = { dir: null, release: () => undefined } as const;
  if (!catalogPath.startsWith("/")) return noop;
  const dir = join(dirname(catalogPath), "tmp");
  const isProcessEnv = env === process.env;
  if (env.SQLITE_TMPDIR) {
    if (isProcessEnv && ownedDir === dir && env.SQLITE_TMPDIR === dir) {
      ownedCount++;
      return { dir, release: makeRelease() };
    }
    return noop;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  env.SQLITE_TMPDIR = dir;
  if (!isProcessEnv) {
    let released = false;
    return {
      dir,
      release: () => {
        if (released) return;
        released = true;
        if (env.SQLITE_TMPDIR === dir) delete env.SQLITE_TMPDIR;
      },
    };
  }
  ownedDir = dir;
  ownedCount = 1;
  return { dir, release: makeRelease() };
}

export async function withProcessSqliteTempDir<
  T extends { readonly close: () => Promise<void> },
>(catalogPath: string, open: () => Promise<T>): Promise<T> {
  const handle = acquireProcessSqliteTempDir(catalogPath);
  try {
    const resource = await open();
    let closing: Promise<void> | undefined;
    return {
      ...resource,
      close: () => (closing ??= resource.close().finally(handle.release)),
    };
  } catch (error) {
    handle.release();
    throw error;
  }
}
