/**
 * Session memory (reading-experience 5.1): one bounded map, least recently
 * used first. Returns the bytes in use after adding `value`.
 */
export function remember<V>(
  cache: Map<string, { value: V; size: number }>,
  key: string,
  value: V,
  size: number,
  limit: number,
  used: number,
): number {
  if (size > limit) return used;
  const previous = cache.get(key);
  if (previous) {
    cache.delete(key);
    used -= previous.size;
  }
  cache.set(key, { value, size });
  used += size;
  for (const [old, entry] of cache) {
    if (used <= limit) break;
    cache.delete(old);
    used -= entry.size;
  }
  return used;
}
/**
 * A read kept once it succeeds, its answer included when that answer is
 * “there is none”. A failed read is not kept: the next use reads again, one
 * request at a time, after a pause that starts at `pause` ms and doubles up
 * to `longest` while it keeps failing; within the pause the use fails at
 * once with the last error.
 */
export function keptRead<T>(
  read: () => Promise<T>,
  pause = 3000,
  longest = 30_000,
): () => Promise<T> {
  let kept: { value: T } | null = null,
    running: Promise<T> | null = null,
    failed: { at: number; wait: number; error: unknown } | null = null;
  return () => {
    if (kept) return Promise.resolve(kept.value);
    if (running) return running;
    if (failed && Date.now() - failed.at < failed.wait)
      return Promise.reject(failed.error);
    running = read().then(
      (value) => {
        kept = { value };
        running = null;
        failed = null;
        return value;
      },
      (error: unknown) => {
        running = null;
        failed = {
          at: Date.now(),
          wait: failed ? Math.min(longest, failed.wait * 2) : pause,
          error,
        };
        throw error;
      },
    );
    return running;
  };
}
