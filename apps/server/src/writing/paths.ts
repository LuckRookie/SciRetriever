/** A path another file has, or that would make a file of a folder. */
export function pathTaken(paths: ReadonlySet<string>, path: string): boolean {
  if (paths.has(path)) return true;
  for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1))
    if (paths.has(path.slice(0, at))) return true;
  for (const other of paths) if (other.startsWith(`${path}/`)) return true;
  return false;
}
