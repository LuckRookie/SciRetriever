/** Stable score identity for Context bundles and cursors. */
export const RETRIEVAL_SCORE_RULE = "weighted-term-frequency-v1" as const;

export class RetrievalStorageError extends Error {
  readonly code:
    | "index-unavailable"
    | "index-corrupt"
    | "index-stale"
    | "index-reconcile-required"
    | "index-storage-full";
  constructor(code: RetrievalStorageError["code"]) {
    super(code);
    this.code = code;
  }
}

export class RetrievalIndexError extends Error {
  constructor(
    readonly code:
      | "index-v4-required"
      | "index-limit"
      | "index-storage-full"
      | "index-cancelled"
      | "index-source-invalid",
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}
export function checkIndexing(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RetrievalIndexError("index-cancelled");
}

export class UnifiedSearchError extends Error {
  constructor(
    readonly code: "unified-search-cursor-invalid" | "unified-search-cancelled",
  ) {
    super(code);
  }
}

/** Searches under way: a closing service refuses new ones and waits for these. */
export class OpenSearches {
  private stopped = false;
  private readonly active = new Set<Promise<unknown>>();

  /** Whatever a cancelled search ends with, it is reported as cancelled. */
  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const cancelled = () => new UnifiedSearchError("unified-search-cancelled");
    if (this.stopped || signal?.aborted) throw cancelled();
    const task = work();
    this.active.add(task);
    try {
      const result = await task;
      if (signal?.aborted) throw cancelled();
      return result;
    } catch (error) {
      throw signal?.aborted ? cancelled() : error;
    } finally {
      this.active.delete(task);
    }
  }
  async close(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.active]);
  }
}
