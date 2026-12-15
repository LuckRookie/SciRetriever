import { AsyncLocalStorage } from "node:async_hooks";
import { isQuotaExhaustedError } from "../application/portal-gate.js";

interface Waiter {
  readonly grant: () => void;
  readonly abort: () => void;
}

/**
 * Shared FIFO concurrency gate for one paper's overlapping Lane 2 work
 * (reading-layer translation + chunk alignment). Shares the paper's configured
 * `[proofread].max_concurrent_pages` budget without adding extra model slots;
 * when capacity is 1 or saturated, requests degrade smoothly to serial order.
 */
class Lane2ConcurrencyGate {
  private readonly limit: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.trunc(limit) || 1);
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      // Hand off the active slot directly so no concurrent arrival can jump the queue
      // or exceed `this.limit` before the waiter resumes.
      next.grant();
    } else {
      this.active--;
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          grant: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
          abort: () => {
            reject(signal?.reason ?? new Error("aborted"));
          },
        };
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          waiter.abort();
        };
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) {
            onAbort();
            return;
          }
        }
        this.queue.push(waiter);
      });
    }
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      this.release();
    }
  }
}

const lane2Gate = new AsyncLocalStorage<Lane2ConcurrencyGate>();

/**
 * Run a Lane 2 model call under the paper's shared concurrency gate when
 * executing inside overlapping reading-layer translation and align. Outside
 * that overlap, invokes `fn` directly with zero overhead.
 */
export function withLane2ModelSlot<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const gate = lane2Gate.getStore();
  return gate ? gate.run(fn, signal) : fn();
}

/**
 * Run `translate` and `align` under one shared concurrency gate so `align`
 * starts immediately after full-text translation publishes (in parallel with
 * reading-layer translation). Normal step failures are caught inside `runStep`
 * and kept completely independent; abort or quota-exhausted errors stop the
 * sibling cleanly and wait for both branches to settle before rethrowing.
 */
/**
 * Run Lane 2 steps (`layers`, then `translate` + `align` overlapped under one
 * shared concurrency gate) with unified non-fatal failure fallback recording.
 */
export async function runLane2Steps(input: {
  readonly concurrency: number;
  readonly signal?: AbortSignal | undefined;
  readonly hasLayers: boolean;
  readonly hasTranslate: boolean;
  readonly hasAlign: boolean;
  readonly executeStep: (
    step: "layers" | "translate" | "align",
    stepSignal: AbortSignal | undefined,
    onTextReady?: () => void,
  ) => Promise<void>;
  readonly recordFallbackFailure: (
    step: "layers" | "translate" | "align",
    reason: string,
  ) => Promise<void>;
}): Promise<void> {
  const runOne = async (
    step: "layers" | "translate" | "align",
    stepSignal: AbortSignal | undefined,
    onTextReady?: () => void,
  ) => {
    try {
      await input.executeStep(step, stepSignal, onTextReady);
    } catch (error) {
      if (stepSignal?.aborted || isQuotaExhaustedError(error)) throw error;
      const reason =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : `${step}-failed`;
      await input.recordFallbackFailure(step, reason);
    }
  };
  if (input.hasLayers) await runOne("layers", input.signal);
  await runLane2TranslateAndAlign({
    concurrency: input.concurrency,
    signal: input.signal,
    hasTranslate: input.hasTranslate,
    hasAlign: input.hasAlign,
    runStep: runOne,
  });
}

async function runLane2TranslateAndAlign(input: {
  readonly concurrency: number;
  readonly signal?: AbortSignal | undefined;
  readonly hasTranslate: boolean;
  readonly hasAlign: boolean;
  readonly runStep: (
    step: "translate" | "align",
    stepSignal: AbortSignal | undefined,
    onTextReady?: () => void,
  ) => Promise<void>;
}): Promise<void> {
  if (!input.hasTranslate && !input.hasAlign) return;
  const gate = new Lane2ConcurrencyGate(input.concurrency);
  const stop = new AbortController();
  const laneSignal = input.signal
    ? AbortSignal.any([input.signal, stop.signal])
    : stop.signal;

  await lane2Gate.run(gate, async () => {
    if (!input.hasTranslate) {
      await input.runStep("align", laneSignal);
      return;
    }
    if (!input.hasAlign) {
      await input.runStep("translate", laneSignal);
      return;
    }
    let alignTask: Promise<void> | undefined;
    let fatal: unknown = null;
    let hasFatal = false;
    const recordFatal = (error: unknown) => {
      if (!hasFatal) {
        hasFatal = true;
        fatal = error;
      }
      stop.abort(error);
    };
    const triggerAlign = () => {
      if (alignTask || laneSignal.aborted) return;
      alignTask = input.runStep("align", laneSignal).catch(recordFatal);
    };
    const translateTask = input
      .runStep("translate", laneSignal, triggerAlign)
      .then(() => {
        // Covers reused full-text translation, non-default language, or
        // text-stage failure (spec 6.8: align still runs).
        if (!alignTask && !laneSignal.aborted) triggerAlign();
      }, recordFatal);
    await translateTask;
    if (alignTask) await alignTask;
    if (hasFatal) throw fatal;
  });
}
