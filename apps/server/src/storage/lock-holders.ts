import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Whether anyone holds a write-admission lock (`write-admission.ts`), read
 * from the kernel's own list: trying the lock would refuse work that starts at
 * that moment. Where the list does not show the holder (some containers and
 * file systems) the answer is false.
 */
export async function protocolLockHeld(path: string): Promise<boolean> {
  const hash = createHash("sha256").update(path).digest("hex");
  const file = await lstat(
    join(dirname(path), ".sciretriever-locks", `catalog-${hash}.lock`),
    { bigint: true },
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return false;
  const hex = (value: bigint) => value.toString(16).padStart(2, "0"),
    major = (file.dev >> 8n) & 0xfffn,
    minor = (file.dev & 0xffn) | ((file.dev >> 12n) & 0xfff00n);
  return (await readFile("/proc/locks", "utf8")).includes(
    ` ${hex(major)}:${hex(minor)}:${file.ino} `,
  );
}
