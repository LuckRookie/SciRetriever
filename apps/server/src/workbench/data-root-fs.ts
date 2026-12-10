import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
  statfs,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { AccountsDataRootErrorCode } from "@sciretriever/contracts";

/**
 * Local disk filesystem allowlist for member library data_root (ADR 0081, spec §2).
 * SQLite libraries require local POSIX locking and reliable fsync; network and
 * userspace filesystems (NFS, SMB/CIFS, FUSE, 9p, Ceph, GlusterFS, etc.) are excluded.
 */
export const LOCAL_FILESYSTEM_TYPES: ReadonlySet<string> = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "zfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "bcachefs",
  "overlay",
  "apfs",
  "hfs",
  "ntfs",
  "ntfs3",
  "vfat",
  "exfat",
]);

export interface MountInfoEntry {
  readonly mountPoint: string;
  readonly fsType: string;
}

export type DataRootFsCheckResult =
  | {
      readonly supported: true;
      readonly fsType: string;
      readonly mountPoint: string;
    }
  | {
      readonly supported: false;
      readonly code: "accounts-data-root-unsupported";
      readonly fsType: string | null;
      readonly mountPoint: string | null;
      readonly reason: string;
    };

function unescapeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/gu, (_m, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

/** Parse Linux `/proc/self/mountinfo` entries into `(mountPoint, fsType)`. */
export function parseMountInfo(content: string): readonly MountInfoEntry[] {
  const entries: MountInfoEntry[] = [];
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split(" ");
    if (fields.length < 10) continue;
    const sep = fields.indexOf("-");
    if (sep < 6 || sep + 1 >= fields.length) continue;
    const mountPoint = unescapeMountField(fields[4]!);
    const fsType = unescapeMountField(fields[sep + 1]!).toLowerCase();
    if (!mountPoint.startsWith("/") || !fsType) continue;
    entries.push({ mountPoint, fsType });
  }
  return entries;
}

/** Find the most specific mount point containing `targetPath` (longest prefix match). */
export function findMountForPath(
  targetPath: string,
  mounts: readonly MountInfoEntry[],
): MountInfoEntry | null {
  const normalized = resolve(targetPath);
  let best: MountInfoEntry | null = null;
  for (const entry of mounts) {
    const mp =
      entry.mountPoint === "/" ? "/" : entry.mountPoint.replace(/\/+$/u, "");
    const matches =
      mp === "/"
        ? normalized.startsWith("/")
        : normalized === mp || normalized.startsWith(`${mp}/`);
    if (!matches) continue;
    if (!best || mp.length > best.mountPoint.length) {
      best = { mountPoint: mp, fsType: entry.fsType };
    }
  }
  return best;
}

async function resolveExistingAncestor(targetPath: string): Promise<string> {
  let cursor = resolve(targetPath);
  for (;;) {
    try {
      return await realpath(cursor);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return cursor;
      cursor = parent;
    }
  }
}

export async function checkDataRootFilesystem(
  dataRoot: string,
  options?: { readonly readMountInfo?: () => Promise<string> },
): Promise<DataRootFsCheckResult> {
  if (typeof dataRoot !== "string" || !dataRoot.startsWith("/")) {
    return {
      supported: false,
      code: "accounts-data-root-unsupported",
      fsType: null,
      mountPoint: null,
      reason: "data_root must be an absolute path",
    };
  }
  const target = await resolveExistingAncestor(dataRoot);
  if (!options?.readMountInfo && process.platform !== "linux") {
    return {
      supported: true,
      fsType: process.platform,
      mountPoint: "/",
    };
  }
  let raw: string;
  try {
    raw = options?.readMountInfo
      ? await options.readMountInfo()
      : await readFile("/proc/self/mountinfo", "utf8");
  } catch {
    return {
      supported: false,
      code: "accounts-data-root-unsupported",
      fsType: null,
      mountPoint: null,
      reason: "unable to inspect mount table",
    };
  }
  const mounts = parseMountInfo(raw);
  const match = findMountForPath(target, mounts);
  if (!match) {
    return {
      supported: false,
      code: "accounts-data-root-unsupported",
      fsType: null,
      mountPoint: null,
      reason: "no matching mount point found",
    };
  }
  if (
    match.fsType === "fuse" ||
    match.fsType.startsWith("fuse.") ||
    !LOCAL_FILESYSTEM_TYPES.has(match.fsType)
  ) {
    return {
      supported: false,
      code: "accounts-data-root-unsupported",
      fsType: match.fsType,
      mountPoint: match.mountPoint,
      reason: `unsupported filesystem type: ${match.fsType}`,
    };
  }
  return {
    supported: true,
    fsType: match.fsType,
    mountPoint: match.mountPoint,
  };
}

export interface DataRootDiskSpace {
  readonly total_bytes: number | null;
  readonly free_bytes: number | null;
}

function clampSafeFsBytes(value: bigint): number {
  if (value <= 0n) return 0;
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  return value >= max ? Number.MAX_SAFE_INTEGER : Number(value);
}

/**
 * Read total and available filesystem space for `dataRoot` via `fs.statfs`
 * (technical 10-accounts.md §§12.1, 12.4). Walks up to the nearest existing
 * ancestor so space is still reported before the directory is created.
 */
export async function readDataRootDiskSpace(
  dataRoot: string,
): Promise<DataRootDiskSpace> {
  if (typeof dataRoot !== "string" || !dataRoot.startsWith("/")) {
    return { total_bytes: null, free_bytes: null };
  }
  try {
    const ancestor = await resolveExistingAncestor(dataRoot);
    const info = await statfs(ancestor, { bigint: true });
    const total = clampSafeFsBytes(info.blocks * info.bsize);
    const free = Math.min(total, clampSafeFsBytes(info.bavail * info.bsize));
    return { total_bytes: total, free_bytes: free };
  } catch {
    return { total_bytes: null, free_bytes: null };
  }
}

export type DataRootValidationResult =
  | { readonly ok: true; readonly path: string; readonly created: boolean }
  | {
      readonly ok: false;
      readonly code: AccountsDataRootErrorCode;
      readonly reason: string;
    };

/**
 * Validate a candidate `[accounts] data_root` path before saving (spec §12.3):
 * 1. Must be an absolute path (`accounts-data-root-not-absolute`).
 * 2. Must be an existing directory, or its immediate parent must exist and be
 *    writable (`accounts-data-root-not-writable`).
 * 3. Must sit on an allowlisted local disk filesystem (`accounts-data-root-unsupported`).
 * 4. Must be writable by the current user (`accounts-data-root-not-writable`);
 *    creates the directory with mode `0700` when absent and all checks pass.
 */
export async function validateAndPrepareDataRoot(
  rawPath: string,
  options?: { readonly readMountInfo?: () => Promise<string> },
): Promise<DataRootValidationResult> {
  if (typeof rawPath !== "string") {
    return {
      ok: false,
      code: "accounts-data-root-not-absolute",
      reason: "data_root must be an absolute path",
    };
  }
  const trimmed = rawPath.trim();
  if (
    !trimmed.startsWith("/") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    return {
      ok: false,
      code: "accounts-data-root-not-absolute",
      reason: "data_root must be an absolute path",
    };
  }
  const target = resolve(trimmed);

  let existed = false;
  try {
    const st = await stat(target);
    if (!st.isDirectory()) {
      return {
        ok: false,
        code: "accounts-data-root-not-writable",
        reason: "data_root path exists and is not a directory",
      };
    }
    existed = true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        ok: false,
        code: "accounts-data-root-not-writable",
        reason: "data_root path cannot be accessed",
      };
    }
    // Reject dangling symlinks rather than trying to mkdir over them.
    try {
      await lstat(target);
      return {
        ok: false,
        code: "accounts-data-root-not-writable",
        reason: "data_root path is an invalid symbolic link",
      };
    } catch {
      // Truly absent.
    }
  }

  if (existed) {
    const fsCheck = await checkDataRootFilesystem(target, options);
    if (!fsCheck.supported) {
      return {
        ok: false,
        code: "accounts-data-root-unsupported",
        reason: fsCheck.reason,
      };
    }
    try {
      await access(target, fsConstants.W_OK | fsConstants.X_OK);
    } catch {
      return {
        ok: false,
        code: "accounts-data-root-not-writable",
        reason: "data_root directory is not writable by the current user",
      };
    }
    return { ok: true, path: target, created: false };
  }

  const parent = dirname(target);
  if (parent === target) {
    return {
      ok: false,
      code: "accounts-data-root-not-writable",
      reason: "data_root parent directory is invalid",
    };
  }
  try {
    const parentStat = await stat(parent);
    if (!parentStat.isDirectory()) {
      return {
        ok: false,
        code: "accounts-data-root-not-writable",
        reason: "data_root parent is not a directory",
      };
    }
  } catch {
    return {
      ok: false,
      code: "accounts-data-root-not-writable",
      reason: "data_root parent directory does not exist",
    };
  }
  try {
    await access(parent, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    return {
      ok: false,
      code: "accounts-data-root-not-writable",
      reason: "data_root parent directory is not writable",
    };
  }

  const fsCheck = await checkDataRootFilesystem(target, options);
  if (!fsCheck.supported) {
    return {
      ok: false,
      code: "accounts-data-root-unsupported",
      reason: fsCheck.reason,
    };
  }

  let created = false;
  try {
    await mkdir(target, { mode: 0o700 });
    created = true;
    if (process.platform !== "win32") {
      await chmod(target, 0o700);
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const st = await stat(target);
        if (!st.isDirectory()) {
          return {
            ok: false,
            code: "accounts-data-root-not-writable",
            reason: "data_root path exists and is not a directory",
          };
        }
      } catch {
        return {
          ok: false,
          code: "accounts-data-root-not-writable",
          reason: "data_root directory cannot be verified",
        };
      }
    } else {
      return {
        ok: false,
        code: "accounts-data-root-not-writable",
        reason: "failed to create data_root directory",
      };
    }
  }

  try {
    await access(target, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    return {
      ok: false,
      code: "accounts-data-root-not-writable",
      reason: "data_root directory is not writable by the current user",
    };
  }

  return { ok: true, path: target, created };
}
