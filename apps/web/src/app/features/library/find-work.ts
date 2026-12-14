import { useEffect, useState } from "react";
import type { ApiClient } from "../../data/api.js";
import { readIntakeBatch } from "../../data/intake-batches.js";
import { isEnded, useProgress } from "../../data/progress.js";

/** How long the number of papers added stays at the ball's corner. */
const COUNT_MS = 2600;

/**
 * The work the 找 ball handed on, by its item in “进行中”, with the lookup
 * batch when there is one. Module-wide, so the ring still turns when the
 * library is left and opened again.
 */
const handed = new Map<string, { batch: string | null; counted: boolean }>();

/** Work the ball handed on, to turn its ring until the item in “进行中” ends. */
export function handOn(item: string, batch: string | null) {
  handed.set(item, { batch, counted: false });
}
/**
 * The ball's ring and corner number (page specs “文献库 → ‘找’球 · 交出之
 * 后”), read from the items in “进行中”: the ring turns while any work it
 * handed on runs; a lookup batch that ends with new papers (`created`, the
 * batch record's “新增”) puts their number at the corner for 2.6 s, timed
 * per ended batch, so a second one with the same number shows its own.
 */
export function useFindWork(api: ApiClient): {
  busy: boolean;
  count: number | null;
} {
  const { items } = useProgress();
  const [count, setCount] = useState<{
    item: string;
    added: number;
  } | null>(null);
  const busy = items.some((item) => handed.has(item.id) && !isEnded(item));
  useEffect(() => {
    const present = new Set(items.map((item) => item.id));
    for (const id of handed.keys()) if (!present.has(id)) handed.delete(id);
    for (const item of items) {
      const mine = handed.get(item.id);
      if (!mine || mine.counted || !isEnded(item)) continue;
      mine.counted = true;
      if (item.state !== "done" || !mine.batch) continue;
      readIntakeBatch(api, mine.batch).then(
        ({ counts }) => {
          if (counts.created > 0)
            setCount({ item: item.id, added: counts.created });
        },
        // The result is in “进行中” already; the number is only a glance.
        () => undefined,
      );
    }
  }, [items, api]);
  useEffect(() => {
    if (!count) return;
    const timer = setTimeout(() => setCount(null), COUNT_MS);
    return () => clearTimeout(timer);
  }, [count]);
  return { busy, count: count?.added ?? null };
}
