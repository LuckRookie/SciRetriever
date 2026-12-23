import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { IntakeBatch } from "@sciretriever/contracts";
import { isActive } from "../../data/imports.js";
import { readIntakeBatch } from "../../data/intake-batches.js";
import { pacedInterval } from "../../data/polling.js";
import { invalidateLibraryContents, useApi } from "../../data/query.js";

export const batchKey = (id: string) => [
  "library",
  "intake-batches",
  "page",
  id,
];

/** A running batch's page reads it this often (page specs “批次页”). */
const BATCH_READ_MS = 3000;
/**
 * A batch of named lines is read every half second in the first seconds
 * after its page opens (page specs “添加文献 · 指定文献”): one line is usually
 * found within a second or two, and a read every 3 seconds left the result
 * waiting about 2.4 seconds more (latency review 2026-12-15, §2.2).
 */
const NAMED_READ_MS = 500,
  NAMED_FAST_FOR_MS = 10_000;

/**
 * The own interval of a batch page's reads (status, preview, report) before
 * `pacedInterval` widens it after slow reads: fast for a named-lines batch
 * still at work within {@link NAMED_FAST_FOR_MS} of `since` (when the page
 * first read it), the usual pace otherwise, and none once the batch ended. A
 * hidden page is not read at all: React Query keeps intervals to visible
 * pages by default.
 */
export function batchReadMs(
  batch: IntakeBatch | undefined,
  since: number,
  now = Date.now(),
): number | false {
  if (!batch) return BATCH_READ_MS;
  if (!isActive(batch)) return false;
  return batch.kind === "import" &&
    batch.request.format === "lookup" &&
    now - since < NAMED_FAST_FOR_MS
    ? NAMED_READ_MS
    : BATCH_READ_MS;
}

/**
 * The batch a page shows, read until it ends. The service takes a batch in
 * by itself (ADR 0079): once this page sees it ended — on the way or already
 * on the first read — the library and folder counts are read again, once.
 */
export function useBatchStatus(id: string) {
  const api = useApi(),
    queries = useQueryClient();
  const [since] = useState(Date.now);
  const status = useQuery({
    queryKey: batchKey(id),
    queryFn: ({ signal }) => readIntakeBatch(api, id, signal),
    refetchInterval: (query) =>
      pacedInterval(query, batchReadMs(query.state.data, since)),
  });
  const batch = status.data;
  const wasActive = useRef<boolean | null>(null);
  useEffect(() => {
    if (!batch) return;
    const active = isActive(batch);
    if (wasActive.current !== false && !active)
      invalidateLibraryContents(queries);
    wasActive.current = active;
  }, [batch, queries]);
  return { status, since };
}
