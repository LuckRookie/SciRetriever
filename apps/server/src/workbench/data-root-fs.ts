import { readFile, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";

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
