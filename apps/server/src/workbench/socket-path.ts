import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { accountSocketPath, portalRunDir } from "./account-store.js";

/**
 * Conservative Unix domain socket path byte limit (Linux sun_path is 107 bytes + NUL;
 * macOS is 103 bytes + NUL). When the default `<home>/.sciretriever/run/<account_id>.sock`
 * exceeds this limit, the portal switches to a short private runtime directory.
 */
export const MAX_UNIX_SOCKET_PATH_BYTES = 100;

const SHORT_HASH_HEX_LENGTH = 16;

export interface PortalSocketRuntimeEnv {
  /** Override XDG_RUNTIME_DIR (null/empty disables XDG lookup). */
  readonly xdgRuntimeDir?: string | null;
  /** Override fallback temp base directory (defaults to `/tmp`). */
  readonly tmpDir?: string;
  /** Override expected numeric UID (defaults to `process.getuid?.()`). */
  readonly uid?: number;
}

export interface ResolvedAccountSocketPath {
  readonly socketPath: string;
  readonly dirPath: string;
  readonly fallback: boolean;
  readonly hashed: boolean;
}

export class PortalSocketDirError extends Error {
  readonly code = "socket-dir-invalid";

  constructor(
    readonly dirPath: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(reason, options);
    this.name = "PortalSocketDirError";
  }
}

/**
 * Ensure `dirPath` exists as a real private directory owned by the current user with mode 0700.
 * Never loosens or silently chmods an already-existing directory that fails security checks.
 */
export async function ensurePrivateSocketDir(
  dirPath: string,
  options?: { readonly uid?: number },
): Promise<string> {
  const expectedUid =
    options?.uid ??
    (typeof process.getuid === "function" ? process.getuid() : undefined);

  let createdByUs = false;
  try {
    await mkdir(dirPath, { mode: 0o700 });
    createdByUs = true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      throw new PortalSocketDirError(
        dirPath,
        `无法创建私有 socket 目录（${dirPath}：${code ?? "unknown"}）。`,
        { cause: error },
      );
    }
  }

  if (createdByUs && process.platform !== "win32") {
    try {
      await chmod(dirPath, 0o700);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new PortalSocketDirError(
        dirPath,
        `无法设置私有 socket 目录权限为 0700（${dirPath}：${code ?? "unknown"}）。`,
        { cause: error },
      );
    }
  }

  let st;
  try {
    st = await lstat(dirPath);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new PortalSocketDirError(
      dirPath,
      `无法检查私有 socket 目录状态（${dirPath}：${code ?? "unknown"}）。`,
      { cause: error },
    );
  }

  if (st.isSymbolicLink()) {
    throw new PortalSocketDirError(
      dirPath,
      `私有 socket 目录不能是符号链接（${dirPath}）。`,
    );
  }
  if (!st.isDirectory()) {
    throw new PortalSocketDirError(
      dirPath,
      `私有 socket 路径不是目录（${dirPath}）。`,
    );
  }
  if (process.platform !== "win32") {
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new PortalSocketDirError(
        dirPath,
        `私有 socket 目录不属于当前用户（${dirPath}，期望 uid ${expectedUid}，实际 uid ${st.uid}）。`,
      );
    }
    const mode = st.mode & 0o777;
    if (mode !== 0o700) {
      const octal = `0${mode.toString(8).padStart(3, "0")}`;
      throw new PortalSocketDirError(
        dirPath,
        `私有 socket 目录权限必须是 0700（${dirPath}，当前为 ${octal}），已拒绝启动。`,
      );
    }
  }

  return dirPath;
}

function fitsWithinSocketLimit(pathValue: string): boolean {
  return Buffer.byteLength(pathValue, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES;
}

/**
 * Resolve the private Unix socket path for an account's library process.
 * - Uses `<systemHome>/.sciretriever/run/<account_id>.sock` when <= 100 UTF-8 bytes.
 * - Otherwise switches to `$XDG_RUNTIME_DIR/sciretriever/` (if valid and short enough)
 *   or `/tmp/sciretriever-<uid>/`, validating ownership, non-symlink, real dir, and 0700.
 * - Keeps `<account_id>.sock` when length permits, or falls back to a 16-hex SHA-256 hash.
 */
export async function resolveAccountSocketPath(
  systemHome: string,
  accountId: string,
  env?: PortalSocketRuntimeEnv,
): Promise<ResolvedAccountSocketPath> {
  const normalizedHome = resolve(systemHome);
  const defaultPath = accountSocketPath(normalizedHome, accountId);

  if (fitsWithinSocketLimit(defaultPath)) {
    const runDir = portalRunDir(normalizedHome);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    return {
      socketPath: defaultPath,
      dirPath: runDir,
      fallback: false,
      hashed: false,
    };
  }

  const uid =
    env?.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const rawXdg =
    env?.xdgRuntimeDir !== undefined
      ? env.xdgRuntimeDir
      : process.env.XDG_RUNTIME_DIR;

  let chosenDir: string | undefined;
  if (typeof rawXdg === "string") {
    const trimmed = rawXdg.trim();
    if (trimmed.startsWith("/")) {
      const xdgBase = resolve(trimmed);
      try {
        const baseStat = await stat(xdgBase);
        if (baseStat.isDirectory()) {
          const xdgDir = join(xdgBase, "sciretriever");
          const minSample = join(
            xdgDir,
            `${"0".repeat(SHORT_HASH_HEX_LENGTH)}.sock`,
          );
          if (fitsWithinSocketLimit(minSample)) {
            chosenDir = xdgDir;
          }
        }
      } catch {
        // Non-existent or inaccessible XDG_RUNTIME_DIR falls back to /tmp/sciretriever-<uid>.
      }
    }
  }

  if (!chosenDir) {
    const tmpBase = resolve(env?.tmpDir ?? "/tmp");
    chosenDir = join(tmpBase, `sciretriever-${uid}`);
  }

  await ensurePrivateSocketDir(chosenDir, { uid });

  const directPath = join(chosenDir, `${accountId}.sock`);
  if (fitsWithinSocketLimit(directPath)) {
    return {
      socketPath: directPath,
      dirPath: chosenDir,
      fallback: true,
      hashed: false,
    };
  }

  const shortHash = createHash("sha256")
    .update(`${normalizedHome}\0${accountId}`)
    .digest("hex")
    .slice(0, SHORT_HASH_HEX_LENGTH);
  const hashedPath = join(chosenDir, `${shortHash}.sock`);
  if (!fitsWithinSocketLimit(hashedPath)) {
    throw new PortalSocketDirError(
      chosenDir,
      `私有 socket 路径超过 ${MAX_UNIX_SOCKET_PATH_BYTES} 字节安全上限（${hashedPath}）。`,
    );
  }

  return {
    socketPath: hashedPath,
    dirPath: chosenDir,
    fallback: true,
    hashed: true,
  };
}
