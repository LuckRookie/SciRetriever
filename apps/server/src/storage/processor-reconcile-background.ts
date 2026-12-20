import { createLogger } from "../logging/index.js";
import type { SqliteProcessorStorage } from "./processor-results.js";

const log = createLogger("processor.reconcile");

/**
 * Idle background runner that clears the one-time `__reconcile__` sentinel after a
 * `processor-projection-dirty` upgrade. Runs verification on the long read lane,
 * can be aborted cleanly on shutdown, and retries on next startup if aborted.
 */
export class ProcessorProjectionReconciler {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly store: SqliteProcessorStorage,
    private readonly delayMs = 100,
  ) {}

  start(): void {
    if (this.closed || this.timer || this.active) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed) return;
      this.active = this.runOnce().finally(() => {
        this.active = null;
      });
    }, this.delayMs);
    this.timer.unref?.();
  }

  private async runOnce(): Promise<void> {
    const { signal } = this.controller;
    try {
      if (signal.aborted) return;
      const needed = await this.store.hasProjectionReconcile(signal);
      if (!needed || signal.aborted) return;
      const result = await this.store.verifyAndReconcileProjections(signal);
      log.info("processor_projection_reconcile_finished", {
        status: result.status,
        stale_results: result.stale_results,
        stale_collections: result.stale_collections,
        reconcile_cleared: result.reconcile_cleared,
      });
    } catch (error) {
      if (signal.aborted || this.closed) return;
      log.warn("processor_projection_reconcile_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.controller.abort();
    if (this.active) await Promise.allSettled([this.active]);
  }
}
