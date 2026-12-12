export function matchesIfNoneMatch(
  value: string | undefined,
  etag: string,
): boolean {
  const header = value?.trim();
  if (!header) return false;
  if (header === "*") return true;
  // Compare weakly and keep commas inside opaque tags inside the item.
  const tags = /[ \t]*(?:(?:W\/)?"([!#-~\u0080-\u00ff]*)"[ \t]*)?(?:,|$)/gy;
  let matched = false;
  while (tags.lastIndex < header.length) {
    const item = tags.exec(header);
    if (!item) return false;
    if (item[1] !== undefined && `"${item[1]}"` === etag) matched = true;
  }
  return matched;
}

export function byteRange(value: string | undefined, size: number) {
  const header = value?.trim();
  // RFC 9110 allows ignoring Range. Use the full response for multiple ranges
  // and leave range units other than bytes to the full representation as well.
  if (!header || !/^bytes=/iu.test(header) || header.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header);
  if (!match || (!match[1] && !match[2])) return "unsatisfiable";
  if (!match[1]) {
    const length = Math.min(Number(match[2]), size);
    return length ? { start: size - length, end: size - 1 } : "unsatisfiable";
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : "unsatisfiable";
}
