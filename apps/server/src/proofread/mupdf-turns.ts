import { availableParallelism, totalmem } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { ConcurrencyGate } from "../application/concurrency-gate.js";

/**
 * MuPDF children running at once in this process, for text and page images
 * alike. Each keeps one core busy and may take 512 MiB: they get at most half
 * the cores and a quarter of the memory. One takes well under a second, so
 * more than four would gain little and slow the server's other work.
 */
const MUPDF_CHILDREN_MAX = Math.max(
  1,
  Math.min(
    4,
    Math.floor(availableParallelism() / 2),
    Math.floor(totalmem() / (4 * 512 * 1024 * 1024)),
  ),
);
/** Every reader and renderer takes its turn here; `signal` leaves the queue. */
export const mupdfChildren = new ConcurrencyGate(MUPDF_CHILDREN_MAX);
/**
 * What an Agent reads takes a place here first, one of half as many. It can
 * thus never fill `mupdfChildren`: importing and proofreading keep the rest,
 * and find at most these few ahead of them. A share is simpler than an order
 * of precedence, which could not free a place that a heavy PDF already holds.
 */
export const onDemandChildren = new ConcurrencyGate(MUPDF_CHILDREN_MAX / 2);

/**
 * What nobody waits for reads one PDF at a time, and none while a person or an
 * Agent has one read.
 */
const backgroundChildren = new ConcurrencyGate(1);
export async function backgroundTurn<T>(
  work: (stop: AbortSignal) => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  while (onDemandChildren.busy)
    await delay(100, undefined, signal ? { signal } : {});
  return mupdfTurn(
    [backgroundChildren, mupdfChildren],
    work,
    timeoutMs,
    signal,
  );
}

/** Work that got no place in time, or did not end in time once it had one. */
export class MupdfTimeout extends Error {}
/** It got no place: nothing was tried. */
export class MupdfBusy extends MupdfTimeout {}
/** The longest wait for a place; a page image may keep one for a minute. */
const QUEUE_MS = 5 * 60_000;

/** Runs `work` until `ms` have passed or `signal` aborts, whichever is first. */
async function limited<T>(
  work: (stop: AbortSignal, started: () => void) => Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  Late: typeof MupdfTimeout = MupdfTimeout,
): Promise<T> {
  const deadline = new AbortController(),
    timer = setTimeout(() => deadline.abort(new Late()), ms),
    stop = signal
      ? AbortSignal.any([signal, deadline.signal])
      : deadline.signal;
  let stopped = () => {};
  try {
    return await Promise.race([
      work(stop, () => clearTimeout(timer)),
      new Promise<never>((_, reject) => {
        stopped = () => reject(stop.reason as Error);
        stop.addEventListener("abort", stopped, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // A combined signal that is listened to, and what it holds, is never freed.
    stop.removeEventListener("abort", stopped);
  }
}
/**
 * Runs `work` with a place in each gate, in order. Its time counts from then
 * on; waiting has a limit of its own. `signal` ends either.
 */
export function mupdfTurn<T>(
  gates: readonly ConcurrencyGate[],
  work: (stop: AbortSignal) => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const [gate, ...rest] = gates;
  if (!gate) return limited(work, timeoutMs, signal);
  return limited(
    (stop, started) =>
      gate.run(() => {
        started();
        return mupdfTurn(rest, work, timeoutMs, signal);
      }, stop),
    QUEUE_MS,
    signal,
    MupdfBusy,
  );
}
