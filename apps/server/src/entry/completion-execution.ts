import { AsyncResource } from "node:async_hooks";
import type {
  AcquisitionAttempt,
  LiteratureId,
  PdfSourceResult,
} from "@sciretriever/contracts";
/** Entry's operation-local submission boundary; it never owns business decisions. */
export type CompletionCommit = <T>(action: () => Promise<T>) => Promise<T>;

export const directCompletionCommit: CompletionCommit = (action) => action();

/** FIFO, drained by its owner before returning the operation report. */
export class CompletionSerialExecutor {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly signal: AbortSignal) {}

  readonly run: CompletionCommit = <T>(action: () => Promise<T>) => {
    const pending = this.tail.then(() => {
      if (this.signal.aborted)
        throw new DOMException("Completion operation cancelled", "AbortError");
      return action();
    });
    // The caller receives the original rejection. A rejected item must not
    // strand subsequent callers or prevent the operation from draining.
    this.tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };

  async drain(): Promise<void> {
    await this.tail;
  }
}

export interface CompletionExecution {
  readonly on_pdf_source_result?: (result: PdfSourceResult) => Promise<void>;
  readonly on_acquisition_attempt?: (
    literatureId: LiteratureId,
    attempt: AcquisitionAttempt,
  ) => Promise<void>;
  /** Yields a batch fast-channel slot and orders handoff into the shared Browser scheduler. */
  readonly on_browser_handoff?: () => Promise<void>;
  readonly commit: CompletionCommit;
  /** PDF acquisition remains within the enclosing target worker. */
  readonly acquire: CompletionCommit;
  /** Stable operation epoch; a normal target refill does not invalidate siblings. */
  readonly generation: number;
  readonly operation_id: string;
}

interface BrowserHandoffEntry {
  readonly index: number;
  readonly release: () => void;
}

/**
 * Yields fast-channel slots immediately when a target escalates to Browser,
 * while handing escalated targets to the shared Browser scheduler in frozen
 * target order without adding a second Browser concurrency limit.
 */
class CompletionBrowserQueue {
  private readonly inFast = new Set<number>();
  private readonly waiting: BrowserHandoffEntry[] = [];
  private readonly onAbort: () => void;
  private drainQueued = false;

  constructor(private readonly signal: AbortSignal) {
    this.onAbort = () => this.abortAll();
    this.signal.addEventListener("abort", this.onAbort, { once: true });
  }

  enterFast(index: number): void {
    this.inFast.add(index);
  }

  leaveFast(index: number): void {
    this.inFast.delete(index);
    this.scheduleDrain();
  }

  handoff(index: number, releaseFastSlot: () => void): Promise<void> {
    this.inFast.delete(index);
    if (this.signal.aborted) {
      releaseFastSlot();
      this.scheduleDrain();
      return Promise.resolve();
    }
    const gate = new Promise<void>((resolve) => {
      const entry: BrowserHandoffEntry = { index, release: resolve };
      const pos = this.waiting.findIndex((item) => item.index > index);
      if (pos < 0) this.waiting.push(entry);
      else this.waiting.splice(pos, 0, entry);
    });
    releaseFastSlot();
    this.scheduleDrain();
    return gate;
  }

  dispose(): void {
    this.signal.removeEventListener("abort", this.onAbort);
    this.abortAll();
  }

  private scheduleDrain(): void {
    if (this.drainQueued) return;
    this.drainQueued = true;
    queueMicrotask(() => {
      this.drainQueued = false;
      this.drain();
    });
  }

  private drain(): void {
    if (this.signal.aborted) {
      this.abortAll();
      return;
    }
    while (this.waiting.length > 0) {
      const head = this.waiting[0]!;
      let blocked = false;
      for (const active of this.inFast) {
        if (active < head.index) {
          blocked = true;
          break;
        }
      }
      if (blocked) break;
      this.waiting.shift()!.release();
    }
  }

  private abortAll(): void {
    while (this.waiting.length > 0) this.waiting.shift()!.release();
  }
}

/**
 * Runs frozen targets with bounded fast-channel concurrency. A target that
 * escalates to Browser yields its fast slot immediately and enters the ordered
 * Browser handoff queue; the operation settles only after all started targets finish.
 */
export async function runCompletionLane<T>(
  targets: readonly T[],
  maxConcurrency: number,
  signal: AbortSignal,
  isStopped: () => boolean,
  runTarget: (
    target: T,
    context: {
      readonly leaveFast: () => void;
      readonly onBrowserHandoff: () => Promise<void>;
    },
  ) => Promise<void>,
): Promise<void> {
  const browserQueue = new CompletionBrowserQueue(signal);
  let next = 0;
  let activeFast = 0;
  const inFlight = new Set<Promise<void>>();
  let resolveDone!: () => void;
  const allDone = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const checkDone = () => {
    if (
      inFlight.size === 0 &&
      (next >= targets.length || signal.aborted || isStopped())
    )
      resolveDone();
  };
  const pump = AsyncResource.bind(() => {
    while (
      activeFast < maxConcurrency &&
      next < targets.length &&
      !signal.aborted &&
      !isStopped()
    ) {
      const index = next++;
      const target = targets[index]!;
      activeFast += 1;
      browserQueue.enterFast(index);
      let fastHeld = true;
      const releaseFastSlot = () => {
        if (!fastHeld) return;
        fastHeld = false;
        activeFast -= 1;
        pump();
      };
      const task = runTarget(target, {
        leaveFast: () => browserQueue.leaveFast(index),
        onBrowserHandoff: () => browserQueue.handoff(index, releaseFastSlot),
      }).finally(() => {
        browserQueue.leaveFast(index);
        releaseFastSlot();
        inFlight.delete(task);
        checkDone();
      });
      inFlight.add(task);
    }
    checkDone();
  });
  try {
    pump();
    await allDone;
  } finally {
    browserQueue.dispose();
  }
}
