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
