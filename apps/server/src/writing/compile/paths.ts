import { posix } from "node:path";

/** Where the manuscript is inside the isolated environment. */
const WORK = "/w";

/**
 * The path in the manuscript of a file as TeX names it, from the main file's
 * directory when relative; null for a file outside, such as a package.
 */
export function manuscriptPath(name: string, directory = "."): string | null {
  const path = posix.resolve(WORK, directory, name).normalize("NFC");
  return path.startsWith(`${WORK}/`) ? path.slice(WORK.length + 1) : null;
}
