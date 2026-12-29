import {
  parseAcquirePdfCounts,
  parseIntakeBatch,
  parseIntakeBatchPage,
  parseIntakeBatchSummaryPage,
  parseLibraryFacets,
  type AcquirePdfSelector,
  type IntakeBatch,
  type IntakeBatchState,
  type IntakeBatchSummary,
  type LibraryQuery,
} from "@sciretriever/contracts";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { ApiClient } from "./api.js";
import { useApi } from "./query.js";
import { pacedInterval } from "./polling.js";

const OPEN_STATES = new Set<IntakeBatch["state"]>([
  "collecting",
  "awaiting-confirmation",
  "running",
]);
// Batches live under the library key: any material change refreshes their PDF counts.
const batchKey = ["library", "intake-batches"] as const;

export async function listIntakeBatches(
  api: ApiClient,
  limit: number,
  cursor: string | null,
  signal?: AbortSignal,
  kinds?: readonly IntakeBatch["kind"][],
) {
  // The list's rows without the two counts only a batch's own page shows
  // (full text, what can be parsed): those read every member of a batch.
  const value = await api.query(
    "intake-batches",
    {
      operation: "list-summary",
      request: { limit, cursor, ...(kinds ? { kinds: [...kinds] } : {}) },
    },
    signal,
  );
  return parseIntakeBatchSummaryPage(value.result);
}
/**
 * States of a batch still being formed (technical 03 6.4.2): collecting,
 * and `awaiting-confirmation` kept on batches from before ADR 0079.
 */
export const COLLECTING_STATES = [
  "collecting",
  "awaiting-confirmation",
] as const satisfies readonly IntakeBatchState[];
/** A batch still being formed: its files sent, or its papers recognized. */
/**
 * Not yet ended. A batch listed by its stored state can read as ended: one
 * whose owning process died is read as finished, interrupted.
 */
export const isOpen = (batch: { readonly state: IntakeBatchState }) =>
  OPEN_STATES.has(batch.state);
export const isCollecting = (batch: { readonly state: IntakeBatchState }) =>
  (COLLECTING_STATES as readonly IntakeBatchState[]).includes(batch.state);
/**
 * The batches in the given states, whoever started them (product interface
 * 2.4.2 `/batches/list` `states`): a few pages at most, each a batch on its
 * way in.
 */
export async function readBatchesByState(
  api: ApiClient,
  states: readonly IntakeBatchState[],
  signal?: AbortSignal,
): Promise<IntakeBatchSummary[]> {
  const rows: IntakeBatchSummary[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 5; page++) {
    const value = parseIntakeBatchPage(
      await api.call(
        "/api/v1/intake/batches/list",
        { cursor, limit: 100, states: [...states] },
        signal,
      ),
    );
    rows.push(...value.items);
    cursor = value.next_cursor;
    if (!cursor) break;
  }
  return rows;
}
/**
 * The batches still being formed: files still being sent, papers being
 * recognized, or a batch whose sending stopped when its page closed.
 */
export const readCollectingBatches = (api: ApiClient, signal?: AbortSignal) =>
  readBatchesByState(api, COLLECTING_STATES, signal);
/**
 * The batches not yet ended (page specs “任务与 Agent 会话”): the ones
 * being formed and the ones running. One query wherever they show: the
 * shell reads it every 15 s for “进行中” and the count beside 任务, the
 * task page every 5 s for its rows, so it is never read twice.
 */
export function useOpenBatches(interval: number) {
  const api = useApi();
  return useQuery({
    queryKey: [...batchKey, "open"],
    queryFn: async ({ signal }) => ({
      at: Date.now(),
      items: await readBatchesByState(api, [...OPEN_STATES], signal),
    }),
    enabled: api.kind === "workspace",
    refetchInterval: (query) => pacedInterval(query, interval),
  });
}
export async function readIntakeBatch(
  api: ApiClient,
  batchId: string,
  signal?: AbortSignal,
) {
  const value = await api.query(
    "intake-batches",
    { operation: "get", request: { batch_id: batchId } },
    signal,
  );
  return parseIntakeBatch(value.result);
}
export async function readLibraryFacets(
  api: ApiClient,
  query: LibraryQuery,
  limit: number,
  signal?: AbortSignal,
  windowCursor: string | null = null,
) {
  const value = await api.query(
    "library-facets",
    { query, limit, ...(windowCursor ? { window_cursor: windowCursor } : {}) },
    signal,
  );
  return parseLibraryFacets(value.result);
}
export async function previewAcquisition(
  api: ApiClient,
  selector: AcquirePdfSelector,
  signal?: AbortSignal,
) {
  const value = await api.query("acquire-pdf-preview", { selector }, signal);
  return parseAcquirePdfCounts(value.result);
}

/** Not yet ended, a day's open batch apart: that one is open all day. */
const underWay = (batch: IntakeBatchSummary) =>
  isOpen(batch) && batch.confirmation !== "per-item";
/** A list of batches is read this often while one of them is under way. */
const ROWS_READ_MS = 3000;
/** Every batch, newest first, a page at a time. */
export function useIntakeBatches() {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: [...batchKey, "all"],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      listIntakeBatches(api, 20, pageParam, signal),
    getNextPageParam: (page) => page.next_cursor,
    refetchInterval: (query) =>
      pacedInterval(
        query,
        query.state.data?.pages.some((page) => page.items.some(underWay))
          ? ROWS_READ_MS
          : false,
      ),
  });
}
/**
 * The newest batches of these kinds. Read again while one is under way:
 * every `quick()` ms when it gives a pace (named lines just added are found
 * within a second or two), or though none is when it gives one (a search
 * asked for, its batch still to come).
 */
export function useRecentBatches(
  kinds: readonly IntakeBatch["kind"][],
  limit: number,
  quick: () => number | null,
) {
  const api = useApi();
  return useQuery({
    queryKey: [...batchKey, "recent", ...kinds],
    queryFn: ({ signal }) => listIntakeBatches(api, limit, null, signal, kinds),
    refetchInterval: (query) =>
      pacedInterval(
        query,
        quick() ??
          (query.state.data?.items.some(underWay) ? ROWS_READ_MS : false),
      ),
  });
}
/** One batch by id, for titles and filter chips. */
export function useIntakeBatch(batchId: string | null) {
  const api = useApi();
  return useQuery({
    queryKey: [...batchKey, "one", batchId],
    queryFn: ({ signal }) => readIntakeBatch(api, batchId!, signal),
    enabled: batchId !== null,
    staleTime: 60_000,
  });
}
