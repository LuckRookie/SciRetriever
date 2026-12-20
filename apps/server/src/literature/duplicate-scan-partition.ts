import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type {
  DuplicateScanPaperRow,
  StoredDuplicatePair,
} from "../storage/sqlite/duplicates-engine.js";
import type {
  DuplicateScanWorkerData,
  DuplicateScanWorkerReply,
  DuplicateScanWorkerRequest,
} from "./duplicate-scan-worker.js";

/** Bounded catalog scan page size and temp-partition chunk size (ADR 0065 §4). */
export const DUPLICATE_SCAN_CHUNK_ROWS = 4_000;
const WORKER_CANCEL_GRACE_MS = 100;

export interface ChunkedDuplicateScanStats {
  readonly paper_count: number;
  readonly indexed_count: number;
  readonly max_resident_papers: number;
  readonly pages_read: number;
  readonly skipped_generic_title_groups: number;
  readonly skipped_generic_title_papers: number;
}

interface ChunkedDuplicateScanResult {
  readonly paper_count: number;
  readonly pairs: StoredDuplicatePair[];
  readonly skipped_generic_title_groups: number;
  readonly skipped_generic_title_papers: number;
}

interface ChunkedDuplicateScanOptions {
  readonly jobId: string;
  readonly fetchPage: (
    afterId: string | null,
    limit: number,
  ) => Promise<readonly DuplicateScanPaperRow[]>;
  readonly pageSize?: number;
  readonly chunkSize?: number;
  readonly tempDir?: string;
  readonly signal?: AbortSignal;
  readonly yieldTurn?: () => Promise<void>;
  readonly onCancelled: () => never;
  readonly onStats?: (stats: ChunkedDuplicateScanStats) => void;
}

function duplicateScanWorkerRuntimeEntry(): {
  readonly url: URL;
  readonly source: boolean;
} {
  const source = import.meta.url.endsWith(".ts");
  return {
    url: new URL(
      source ? "./duplicate-scan-worker.ts" : "./duplicate-scan-worker.js",
      import.meta.url,
    ),
    source,
  };
}

class ScanWorkerCancelled extends Error {
  constructor() {
    super("duplicate-scan-cancelled");
  }
}

interface ActiveScanWorker {
  readonly sendPage: (rows: readonly DuplicateScanPaperRow[]) => Promise<void>;
  readonly finish: () => Promise<{
    readonly pairs: StoredDuplicatePair[];
    readonly stats: ChunkedDuplicateScanStats;
  }>;
  readonly cancelAndClose: () => Promise<void>;
}

function workerExecArgv(source: boolean): string[] {
  return [
    ...process.execArgv.filter(
      (argument) =>
        !argument.startsWith("--input-type") &&
        argument !== "--experimental-strip-types",
    ),
    ...(source ? ["--experimental-strip-types"] : []),
  ];
}

interface WorkerSessionState {
  readonly pairs: StoredDuplicatePair[];
  readonly exitPromise: Promise<void>;
  exited: boolean;
  cancellationRequested: boolean;
  settledWaiter: {
    resolve: (reply: DuplicateScanWorkerReply) => void;
    reject: (error: Error) => void;
  } | null;
  cancelTimer: ReturnType<typeof setTimeout> | null;
  readonly triggerCancel: () => void;
  readonly onAbort: () => void;
}

function attachWorkerLifecycle(
  worker: Worker,
  cancelFlag: Int32Array,
  signal: AbortSignal | undefined,
): WorkerSessionState {
  let exitResolver: (() => void) | null = null;
  const exitPromise = new Promise<void>((resolve) => {
    exitResolver = resolve;
  });
  const failWaiter = (error: Error) => {
    const waiter = state.settledWaiter;
    state.settledWaiter = null;
    waiter?.reject(error);
  };
  const triggerCancel = () => {
    if (state.cancellationRequested) return;
    state.cancellationRequested = true;
    Atomics.store(cancelFlag, 0, 1);
    if (!state.exited) {
      try {
        const msg: DuplicateScanWorkerRequest = { type: "cancel" };
        worker.postMessage(msg);
      } catch {
        /* worker may already be closing */
      }
      state.cancelTimer = setTimeout(() => {
        state.cancelTimer = null;
        if (!state.exited) void worker.terminate();
      }, WORKER_CANCEL_GRACE_MS);
      state.cancelTimer.unref();
    }
    failWaiter(new ScanWorkerCancelled());
  };
  const onAbort = () => triggerCancel();
  const state: WorkerSessionState = {
    pairs: [],
    exitPromise,
    exited: false,
    cancellationRequested: false,
    settledWaiter: null,
    cancelTimer: null,
    triggerCancel,
    onAbort,
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  worker.on("message", (reply: DuplicateScanWorkerReply) => {
    if (reply.type === "pairs-chunk") {
      for (const pair of reply.pairs) state.pairs.push(pair);
      return;
    }
    const waiter = state.settledWaiter;
    state.settledWaiter = null;
    if (!waiter) return;
    if (reply.type === "cancelled") waiter.reject(new ScanWorkerCancelled());
    else if (reply.type === "error") waiter.reject(new Error(reply.message));
    else waiter.resolve(reply);
  });
  worker.on("error", (error) => {
    failWaiter(
      state.cancellationRequested
        ? new ScanWorkerCancelled()
        : error instanceof Error
          ? error
          : new Error(String(error)),
    );
  });
  worker.on("exit", (code) => {
    state.exited = true;
    if (state.cancelTimer) {
      clearTimeout(state.cancelTimer);
      state.cancelTimer = null;
    }
    signal?.removeEventListener("abort", onAbort);
    if (state.settledWaiter) {
      failWaiter(
        state.cancellationRequested
          ? new ScanWorkerCancelled()
          : new Error(`duplicate-scan-worker exited unexpectedly (${code})`),
      );
    }
    exitResolver?.();
  });
  return state;
}

function spawnScanWorker(
  jobId: string,
  chunkSize: number,
  tempDir: string,
  signal: AbortSignal | undefined,
): ActiveScanWorker {
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const runtime = duplicateScanWorkerRuntimeEntry();
  const cancelBuffer = new SharedArrayBuffer(4);
  const cancelFlag = new Int32Array(cancelBuffer);
  const workerData: DuplicateScanWorkerData = {
    jobId,
    chunkSize,
    tempDir,
    cancelBuffer,
  };
  const worker = new Worker(runtime.url, {
    execArgv: workerExecArgv(runtime.source),
    workerData,
  });
  const state = attachWorkerLifecycle(worker, cancelFlag, signal);

  const request = (
    msg: DuplicateScanWorkerRequest,
  ): Promise<DuplicateScanWorkerReply> => {
    if (state.cancellationRequested || signal?.aborted) {
      state.triggerCancel();
      return Promise.reject(new ScanWorkerCancelled());
    }
    if (state.exited) {
      return Promise.reject(new Error("duplicate-scan-worker already exited"));
    }
    return new Promise<DuplicateScanWorkerReply>((resolve, reject) => {
      state.settledWaiter = { resolve, reject };
      worker.postMessage(msg);
    });
  };

  return {
    sendPage: async (rows) => {
      const reply = await request({ type: "page", rows });
      if (reply.type !== "page-ack") {
        throw new Error(`unexpected worker reply: ${reply.type}`);
      }
    },
    finish: async () => {
      const reply = await request({ type: "finish" });
      if (reply.type !== "done") {
        throw new Error(`unexpected worker reply: ${reply.type}`);
      }
      await state.exitPromise;
      return {
        pairs: state.pairs,
        stats: {
          paper_count: reply.paper_count,
          indexed_count: reply.indexed_count,
          max_resident_papers: reply.max_resident_papers,
          pages_read: reply.pages_read,
          skipped_generic_title_groups: reply.skipped_generic_title_groups,
          skipped_generic_title_papers: reply.skipped_generic_title_papers,
        },
      };
    },
    cancelAndClose: async () => {
      signal?.removeEventListener("abort", state.onAbort);
      if (!state.exited) {
        state.triggerCancel();
        await state.exitPromise;
      }
    },
  };
}

/**
 * Constant-memory chunked duplicate scan executing inside a dedicated
 * `worker_threads` worker backed by a disposable unlinked SQLite partition
 * under `<libraryDir>/tmp`. Main thread only streams catalog pages from the
 * read lane and receives chunked pair results, keeping event-loop lag minimal.
 */
export async function runChunkedDuplicateScan(
  options: ChunkedDuplicateScanOptions,
): Promise<ChunkedDuplicateScanResult> {
  if (options.signal?.aborted) options.onCancelled();
  const pageSize = Math.max(1, options.pageSize ?? DUPLICATE_SCAN_CHUNK_ROWS);
  const chunkSize = Math.max(1, options.chunkSize ?? DUPLICATE_SCAN_CHUNK_ROWS);
  const tempDir =
    options.tempDir ?? join(tmpdir(), "sciretriever-duplicate-scan");
  const worker = spawnScanWorker(
    options.jobId,
    chunkSize,
    tempDir,
    options.signal,
  );
  try {
    let afterId: string | null = null;
    for (;;) {
      if (options.signal?.aborted) throw new ScanWorkerCancelled();
      const page = await options.fetchPage(afterId, pageSize);
      if (options.signal?.aborted) throw new ScanWorkerCancelled();
      await worker.sendPage(page);
      if (options.yieldTurn) await options.yieldTurn();
      if (page.length < pageSize) break;
      afterId = page.at(-1)!.literature_id;
    }
    const { pairs, stats } = await worker.finish();
    options.onStats?.(stats);
    return {
      paper_count: stats.paper_count,
      pairs,
      skipped_generic_title_groups: stats.skipped_generic_title_groups,
      skipped_generic_title_papers: stats.skipped_generic_title_papers,
    };
  } catch (error) {
    await worker.cancelAndClose();
    if (error instanceof ScanWorkerCancelled || options.signal?.aborted) {
      options.onCancelled();
    }
    throw error;
  }
}
