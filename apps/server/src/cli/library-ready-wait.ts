import type { PortalLibraryResolution } from "../workbench/portal-http.js";

/** Maximum time the portal waits for a starting/restarting library before returning 503 library-restarting. */
export const LIBRARY_READY_WAIT_MS = 15_000;
/** Retry-After header (seconds) advertised when returning 503 library-restarting. */
const LIBRARY_RESTART_RETRY_AFTER_SECONDS = 3;
/** Window to let a closing/dying worker's exit event propagate after a socket connect failure. */
const CONNECT_ERROR_EXIT_GRACE_MS = 2_000;

export interface LibrarySocketWaitHandle {
  readonly failed: boolean;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly alwaysOn: boolean;
  readonly isOpen: boolean;
  readonly isStarting: boolean;
  readonly isClosing: boolean;
  readonly socketPath: string;
  readonly startupWaiter: Promise<string | null> | undefined;
  touch(): void;
  waitClosing(): Promise<void>;
  waitChildExit(): Promise<void>;
}

export type LibraryAdmissionStepResult =
  | { readonly kind: "ready"; readonly socketPath: string }
  | { readonly kind: "wait"; readonly promise: Promise<string | null> }
  | { readonly kind: "retry" }
  | {
      readonly kind: "error";
      readonly code: "library-unavailable" | "library-capacity";
    };

type DeadlineRaceResult<T> =
  | { readonly kind: "resolved"; readonly value: T }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" };

async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<DeadlineRaceResult<T>> {
  if (signal?.aborted) return { kind: "aborted" };
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return { kind: "timeout" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<DeadlineRaceResult<T>>((resolve) => {
      let settled = false;
      const done = (result: DeadlineRaceResult<T>) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      timer = setTimeout(() => done({ kind: "timeout" }), remaining);
      timer.unref();
      if (signal) {
        onAbort = () => done({ kind: "aborted" });
        signal.addEventListener("abort", onAbort, { once: true });
      }
      void promise.then(
        (value) => done({ kind: "resolved", value }),
        () => done({ kind: "resolved", value: null as T }),
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function unavailableResolution(
  lib?: LibrarySocketWaitHandle,
): PortalLibraryResolution {
  return {
    ok: false,
    code: "library-unavailable",
    ...(lib?.failureCode
      ? {
          failure_code: lib.failureCode,
          ...(lib.failureReason ? { failure_reason: lib.failureReason } : {}),
        }
      : {}),
  };
}

function restartingResolution(): PortalLibraryResolution {
  return {
    ok: false,
    code: "library-restarting",
    retry_after: LIBRARY_RESTART_RETRY_AFTER_SECONDS,
  };
}

/**
 * Wait for an account's library socket up to `waitTimeoutMs` without holding the
 * supervisor admission lock or blocking other accounts.
 */
export async function waitForLibrarySocket(params: {
  readonly waitTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly afterConnectError?: boolean;
  readonly isStopping: () => boolean;
  readonly isAccountActive: () => boolean;
  readonly getLibrary: () => LibrarySocketWaitHandle | undefined;
  readonly admitAndStart: () => Promise<LibraryAdmissionStepResult>;
}): Promise<PortalLibraryResolution> {
  const deadline = Date.now() + Math.max(0, params.waitTimeoutMs);
  let handleConnectRace = Boolean(params.afterConnectError);

  const timeoutOutcome = (): PortalLibraryResolution => {
    const latest = params.getLibrary();
    if (params.isStopping() || !params.isAccountActive() || latest?.failed) {
      return unavailableResolution(latest);
    }
    return restartingResolution();
  };

  for (;;) {
    if (
      params.signal?.aborted ||
      params.isStopping() ||
      !params.isAccountActive()
    ) {
      return { ok: false, code: "library-unavailable" };
    }
    const existing = params.getLibrary();
    if (existing) {
      if (existing.failed) return unavailableResolution(existing);
      if (handleConnectRace && existing.isOpen) {
        handleConnectRace = false;
        const raced = await raceWithDeadline(
          existing.waitChildExit(),
          Math.min(deadline, Date.now() + CONNECT_ERROR_EXIT_GRACE_MS),
          params.signal,
        );
        if (raced.kind === "aborted") {
          return { ok: false, code: "library-unavailable" };
        }
        if (raced.kind === "resolved") {
          // Let worker.once("exit") finish setting startupWaiter / failed.
          await Promise.resolve();
          continue;
        }
      }
      handleConnectRace = false;
      if (existing.isOpen) {
        existing.touch();
        return { ok: true, socketPath: existing.socketPath };
      }
      if (existing.startupWaiter) {
        const waited = await raceWithDeadline(
          existing.startupWaiter,
          deadline,
          params.signal,
        );
        if (waited.kind === "aborted") {
          return { ok: false, code: "library-unavailable" };
        }
        if (waited.kind === "timeout") return timeoutOutcome();
        if (waited.value) {
          params.getLibrary()?.touch();
          return { ok: true, socketPath: waited.value };
        }
        const latest = params.getLibrary();
        if (
          params.isStopping() ||
          !params.isAccountActive() ||
          !latest ||
          latest.failed
        ) {
          return unavailableResolution(latest);
        }
        if (latest.isOpen) {
          latest.touch();
          return { ok: true, socketPath: latest.socketPath };
        }
        if (latest.startupWaiter || latest.isClosing) continue;
        if (latest.alwaysOn) return unavailableResolution(latest);
      }
      if (existing.isClosing) {
        const waited = await raceWithDeadline(
          existing.waitClosing(),
          deadline,
          params.signal,
        );
        if (waited.kind === "aborted") {
          return { ok: false, code: "library-unavailable" };
        }
        if (waited.kind === "timeout") return timeoutOutcome();
        continue;
      }
      if (existing.alwaysOn) {
        return unavailableResolution(existing);
      }
    }
    handleConnectRace = false;

    const startResult = await params.admitAndStart();
    if (startResult.kind === "ready") {
      return { ok: true, socketPath: startResult.socketPath };
    }
    if (startResult.kind === "retry") {
      if (Date.now() >= deadline) return timeoutOutcome();
      continue;
    }
    if (startResult.kind === "error") {
      return startResult.code === "library-capacity"
        ? { ok: false, code: "library-capacity" }
        : unavailableResolution(params.getLibrary());
    }
    const waited = await raceWithDeadline(
      startResult.promise,
      deadline,
      params.signal,
    );
    if (waited.kind === "aborted") {
      return { ok: false, code: "library-unavailable" };
    }
    if (waited.kind === "timeout") return timeoutOutcome();
    if (waited.value) {
      params.getLibrary()?.touch();
      return { ok: true, socketPath: waited.value };
    }
    const latest = params.getLibrary();
    if (
      params.isStopping() ||
      !params.isAccountActive() ||
      !latest ||
      latest.failed ||
      (!latest.isOpen && !latest.startupWaiter && !latest.isClosing)
    ) {
      return unavailableResolution(latest);
    }
  }
}
