interface Waiter {
  readonly grant: () => void;
  readonly abort: () => void;
}

/** Lets at most `limit` callers run at once; the rest wait in order. */
export class ConcurrencyGate {
  private readonly limit: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.trunc(limit) || 1);
  }

  /** Someone is at work or waits to be. */
  get busy(): boolean {
    return this.active > 0;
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
