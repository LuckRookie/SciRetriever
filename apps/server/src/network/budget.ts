export type NetworkBudgetFailureReason = "budget" | "budget-backoff";

export class NetworkBudgetError extends Error {
  readonly code = "network-budget" as const;
  readonly retry_after_ms?: number;
  constructor(
    readonly reason: NetworkBudgetFailureReason = "budget",
    options: { readonly retryAfterMs?: number } = {},
  ) {
    super(
      reason === "budget-backoff"
        ? "network budget is blocked by active backoff past caller deadline"
        : "network budget operation failed",
    );
    this.name = "NetworkBudgetError";
    if (options.retryAfterMs !== undefined)
      this.retry_after_ms = options.retryAfterMs;
  }
}

export interface AccessRatePolicy {
  /** Legacy connection pools use host feedback; a declared quota group shares it. */
  readonly retryAfterScope?: "host" | "group";
  readonly minimumIntervalMs?: number;
  readonly windows?: readonly {
    readonly requests: number;
    readonly durationMs: number;
  }[];
  /** Backoff when a service returns 429 without Retry-After. */
  readonly rateLimitBackoffMs?: number;
  readonly quotaHeaders?: {
    readonly retryAfter: string;
    readonly remaining: string;
  };
  /** Local shared backoff for HTTP 5xx without Retry-After; not server rate feedback. */
  readonly serverErrorBackoffMs?: number;
}

export interface BudgetLimits extends AccessRatePolicy {
  readonly maxConcurrency: number;
  readonly maxHostConcurrency?: number;
  readonly maxResponseBytes: number;
  readonly maxRedirects: number;
  readonly maxRetries: number;
  readonly maxRetryAfterMs?: number;
}

export interface BudgetAcquireOptions {
  signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly usage?: BudgetUsage;
  /** Optional account key for cross-library round-robin fairness in portal mode. */
  readonly accountId?: string;
}

export interface BudgetUsage {
  readonly limits: BudgetLimits;
  consumeResponse(bytes: number): void;
  consumeRedirect(): void;
  consumeRetry(): void;
}

export interface BudgetPermit {
  readonly scope: string;
  readonly host: string;
  readonly limits: BudgetLimits;
  consumeResponse(bytes: number): void;
  consumeRedirect(): void;
  consumeRetry(): void;
  release(): void;
}

export interface BudgetClock {
  now(): number;
  setTimeout(
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

const systemClock: BudgetClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

interface Waiter {
  readonly scope: string;
  readonly host: string;
  readonly limits: BudgetLimits;
  readonly usage: BudgetUsage;
  readonly accountId?: string;
  readonly deadline?: number;
  readonly resolve: (permit: BudgetPermit) => void;
  readonly reject: (error: NetworkBudgetError) => void;
  signal?: AbortSignal;
  timeout?: ReturnType<typeof setTimeout>;
  abort: (() => void) | undefined;
  active: boolean;
}

interface State {
  active: number;
  maxConcurrency: number;
  queue: Waiter[];
  minimumIntervalMs: number;
  lastStart: number;
  starts: number[];
  windows: Map<number, number>;
  blockedUntil: number;
  hostBlockedUntil: Map<string, number>;
  lastAccountId?: string;
  wake?: ReturnType<typeof setTimeout>;
}

function invalid(): never {
  throw new NetworkBudgetError();
}

/** Parse the server delay before applying a caller's local waiting policy. */
export function retryAfterDelay(value: string, now = Date.now()): number {
  if (typeof value !== "string" || /[\r\n]/u.test(value)) invalid();
  const trimmed = value.trim();
  let milliseconds: number;
  if (/^\d+$/u.test(trimmed)) {
    milliseconds = Number(trimmed) * 1000;
  } else if (
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(
      trimmed,
    )
  ) {
    milliseconds = Math.max(0, Date.parse(trimmed) - now);
  } else invalid();
  if (!Number.isSafeInteger(milliseconds)) invalid();
  return milliseconds;
}

export function isQuotaRejection(
  status: number | undefined,
  header: (name: string) => string | undefined,
  quota?: AccessRatePolicy["quotaHeaders"],
): boolean {
  return (
    status === 429 ||
    (status === 403 &&
      quota !== undefined &&
      header(quota.remaining)?.trim() === "0" &&
      header(quota.retryAfter) !== undefined)
  );
}
function checkName(value: string): void {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 253 ||
    /[\s\p{Cc}\p{Cf}]/u.test(value)
  )
    invalid();
}
function checkLimits(limits: BudgetLimits): BudgetLimits {
  if (typeof limits !== "object" || limits === null) invalid();
  const positiveValues = [limits.maxConcurrency, limits.maxResponseBytes];
  if (
    positiveValues.some(
      (value) => !Number.isSafeInteger(value) || value <= 0,
    ) ||
    !Number.isSafeInteger(limits.maxRedirects) ||
    limits.maxRedirects < 0 ||
    !Number.isSafeInteger(limits.maxRetries) ||
    limits.maxRetries < 0
  )
    invalid();
  if (
    limits.maxHostConcurrency !== undefined &&
    (!Number.isSafeInteger(limits.maxHostConcurrency) ||
      limits.maxHostConcurrency <= 0)
  )
    invalid();
  if (
    limits.maxRetryAfterMs !== undefined &&
    (!Number.isSafeInteger(limits.maxRetryAfterMs) ||
      limits.maxRetryAfterMs < 0)
  )
    invalid();
  for (const value of [
    limits.minimumIntervalMs,
    limits.rateLimitBackoffMs,
    limits.serverErrorBackoffMs,
  ])
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      invalid();
  if (
    limits.retryAfterScope !== undefined &&
    !["host", "group"].includes(limits.retryAfterScope)
  )
    invalid();
  if (limits.windows !== undefined && !Array.isArray(limits.windows)) invalid();
  for (const window of limits.windows ?? [])
    if (
      !window ||
      !Number.isSafeInteger(window.requests) ||
      window.requests < 1 ||
      !Number.isSafeInteger(window.durationMs) ||
      window.durationMs < 1
    )
      invalid();
  return Object.freeze({
    ...limits,
    ...(limits.windows
      ? {
          windows: Object.freeze(
            limits.windows.map((item) => Object.freeze({ ...item })),
          ),
        }
      : {}),
  });
}

function newState(limits: BudgetLimits): State {
  return {
    active: 0,
    maxConcurrency: limits.maxConcurrency,
    queue: [],
    minimumIntervalMs: 0,
    lastStart: -Infinity,
    starts: [],
    windows: new Map(),
    blockedUntil: 0,
    hostBlockedUntil: new Map(),
  };
}

function tighten(state: State, limits: BudgetLimits): void {
  state.maxConcurrency = Math.min(state.maxConcurrency, limits.maxConcurrency);
  state.minimumIntervalMs = Math.max(
    state.minimumIntervalMs,
    limits.minimumIntervalMs ?? 0,
  );
  for (const window of limits.windows ?? [])
    state.windows.set(
      window.durationMs,
      Math.min(
        state.windows.get(window.durationMs) ?? Infinity,
        window.requests,
      ),
    );
}
function checkNonnegativeInteger(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) invalid();
}

/** Validate scope, host, and limits through the canonical budget rules. */
export function validateBudgetTarget(
  scope: string,
  host: string,
  limits: BudgetLimits,
): BudgetLimits {
  checkName(scope);
  checkName(host);
  return checkLimits(limits);
}

export function createBudgetUsage(limits: BudgetLimits): BudgetUsage {
  const checked = checkLimits(limits);
  let responseBytes = 0;
  let redirects = 0;
  let retries = 0;
  return {
    limits: checked,
    consumeResponse: (bytes) => {
      checkNonnegativeInteger(bytes);
      responseBytes += bytes;
      if (responseBytes > checked.maxResponseBytes) invalid();
    },
    consumeRedirect: () => {
      if (++redirects > checked.maxRedirects) invalid();
    },
    consumeRetry: () => {
      if (++retries > checked.maxRetries) invalid();
    },
  };
}

export class NetworkBudgetCoordinator {
  private readonly states = new Map<string, State>();
  private readonly hostActive = new Map<string, number>();
  private readonly hostLimits = new Map<string, number>();
  private closed = false;
  private readonly clock: BudgetClock;

  constructor(clock: BudgetClock = systemClock) {
    this.clock = clock;
  }

  acquire(
    scope: string,
    host: string,
    limits: BudgetLimits,
    options: BudgetAcquireOptions = {},
  ): Promise<BudgetPermit> {
    if (this.closed) return Promise.reject(new NetworkBudgetError());
    checkName(scope);
    checkName(host);
    const checked = checkLimits(limits);
    if (typeof options !== "object" || options === null) invalid();
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
    )
      invalid();
    if (
      options.signal !== undefined &&
      !(options.signal instanceof AbortSignal)
    )
      invalid();
    const state = this.states.get(scope) ?? newState(checked);
    tighten(state, checked);
    const hostLimit = checked.maxHostConcurrency ?? checked.maxConcurrency;
    this.hostLimits.set(
      host,
      Math.min(this.hostLimits.get(host) ?? hostLimit, hostLimit),
    );
    this.states.set(scope, state);
    if (options.signal?.aborted)
      return Promise.reject(new NetworkBudgetError());
    const now = this.clock.now();
    const deadline =
      options.timeoutMs !== undefined ? now + options.timeoutMs : undefined;
    if (deadline !== undefined) {
      const blockedUntil = this.backoffUntil(state, host);
      if (blockedUntil > deadline) {
        return Promise.reject(
          new NetworkBudgetError("budget-backoff", {
            retryAfterMs: Math.max(1, Math.ceil(blockedUntil - now)),
          }),
        );
      }
    }
    return new Promise<BudgetPermit>((resolve, reject) => {
      const waiter: Waiter = {
        scope,
        host,
        limits: checked,
        ...(options.accountId !== undefined
          ? { accountId: options.accountId }
          : {}),
        ...(deadline !== undefined ? { deadline } : {}),
        resolve,
        reject,
        usage: options.usage ?? createBudgetUsage(checked),
        abort: undefined,
        active: true,
      };
      if (options.signal !== undefined) waiter.signal = options.signal;
      waiter.abort = () => this.cancelWaiter(state, waiter);
      waiter.signal?.addEventListener("abort", waiter.abort, { once: true });
      if (options.timeoutMs !== undefined)
        waiter.timeout = this.clock.setTimeout(
          () => this.cancelWaiter(state, waiter),
          options.timeoutMs,
        );
      state.queue.push(waiter);
      this.pump(scope, state);
    });
  }

  applyRetryAfter(
    scope: string,
    host: string,
    seconds: number,
    limits: BudgetLimits,
  ): void {
    checkName(scope);
    checkName(host);
    const checked = checkLimits(limits);
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0)
      invalid();
    const bounded = Math.min(
      seconds * 1000,
      checked.maxRetryAfterMs ?? 120_000,
    );
    const state = this.states.get(scope) ?? newState(checked);
    tighten(state, checked);
    const until = this.clock.now() + bounded;
    if (checked.retryAfterScope === "group")
      state.blockedUntil = Math.max(state.blockedUntil, until);
    else
      state.hostBlockedUntil.set(
        host,
        Math.max(state.hostBlockedUntil.get(host) ?? 0, until),
      );
    this.states.set(scope, state);
    this.pump(scope, state);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const state of this.states.values()) {
      if (state.wake !== undefined) this.clock.clearTimeout(state.wake);
      for (const waiter of [...state.queue]) this.cancelWaiter(state, waiter);
    }
  }

  /** Parse a response Retry-After value without allowing an unbounded delay. */
  retryAfterMilliseconds(
    value: string,
    limits: BudgetLimits,
    now = this.clock.now(),
  ): number {
    const checked = checkLimits(limits);
    return Math.min(
      retryAfterDelay(value, now),
      checked.maxRetryAfterMs ?? 120_000,
    );
  }

  private canGrant(state: State, waiter: Waiter): boolean {
    if (state.active >= state.maxConcurrency) return false;
    if (
      (this.hostActive.get(waiter.host) ?? 0) >=
      this.hostLimits.get(waiter.host)!
    )
      return false;
    return true;
  }

  private backoffUntil(state: State, host: string): number {
    return Math.max(state.blockedUntil, state.hostBlockedUntil.get(host) ?? 0);
  }

  private readyAt(state: State, host: string): number {
    const now = this.clock.now();
    const retention = Math.max(0, ...state.windows.keys());
    state.starts = state.starts.filter((at) => at > now - retention);
    let at = Math.max(
      this.backoffUntil(state, host),
      state.lastStart + state.minimumIntervalMs,
    );
    for (const [duration, requests] of state.windows) {
      const starts = state.starts.filter((value) => value > now - duration);
      if (starts.length >= requests)
        at = Math.max(at, starts[starts.length - requests]! + duration);
    }
    return at;
  }

  private grantWaiter(scope: string, state: State, waiter: Waiter): void {
    const index = state.queue.indexOf(waiter);
    if (index >= 0) state.queue.splice(index, 1);
    waiter.active = false;
    if (waiter.timeout !== undefined) this.clock.clearTimeout(waiter.timeout);
    waiter.signal?.removeEventListener("abort", waiter.abort!);
    state.active += 1;
    state.lastStart = this.clock.now();
    if (state.windows.size) state.starts.push(state.lastStart);
    this.hostActive.set(
      waiter.host,
      (this.hostActive.get(waiter.host) ?? 0) + 1,
    );
    if (waiter.accountId !== undefined) state.lastAccountId = waiter.accountId;
    waiter.resolve(this.createPermit(scope, state, waiter));
  }

  private pump(scope: string, state: State): void {
    if (this.closed) return;
    if (state.wake !== undefined) {
      this.clock.clearTimeout(state.wake);
      delete state.wake;
    }
    const now = this.clock.now();
    for (const waiter of [...state.queue]) {
      if (!waiter.active || waiter.deadline === undefined) continue;
      const blockedUntil = this.backoffUntil(state, waiter.host);
      if (blockedUntil > waiter.deadline) {
        this.cancelWaiter(
          state,
          waiter,
          new NetworkBudgetError("budget-backoff", {
            retryAfterMs: Math.max(1, Math.ceil(blockedUntil - now)),
          }),
        );
      }
    }
    let nextWake = Infinity;
    const useAccountRoundRobin = state.queue.some(
      (waiter) => waiter.accountId !== undefined,
    );
    if (!useAccountRoundRobin) {
      for (const waiter of [...state.queue]) {
        if (!waiter.active) continue;
        if (!this.canGrant(state, waiter)) continue;
        const readyAt = this.readyAt(state, waiter.host);
        const delay = readyAt - this.clock.now();
        if (delay > 0) {
          nextWake = Math.min(nextWake, readyAt);
          continue;
        }
        this.grantWaiter(scope, state, waiter);
      }
    } else {
      for (;;) {
        const accounts: string[] = [];
        const byAccount = new Map<string, Waiter[]>();
        for (const waiter of state.queue) {
          if (!waiter.active) continue;
          const key = waiter.accountId ?? "";
          let list = byAccount.get(key);
          if (!list) {
            list = [];
            byAccount.set(key, list);
            accounts.push(key);
          }
          list.push(waiter);
        }
        if (accounts.length === 0) break;
        const lastIndex =
          state.lastAccountId === undefined
            ? -1
            : accounts.indexOf(state.lastAccountId);
        const startIndex =
          lastIndex >= 0 ? (lastIndex + 1) % accounts.length : 0;
        let granted = false;
        let passWake = Infinity;
        for (let offset = 0; offset < accounts.length; offset++) {
          const accountKey = accounts[(startIndex + offset) % accounts.length]!;
          const list = byAccount.get(accountKey)!;
          for (const waiter of list) {
            if (!waiter.active) continue;
            if (!this.canGrant(state, waiter)) continue;
            const readyAt = this.readyAt(state, waiter.host);
            const delay = readyAt - this.clock.now();
            if (delay > 0) {
              passWake = Math.min(passWake, readyAt);
              continue;
            }
            this.grantWaiter(scope, state, waiter);
            granted = true;
            break;
          }
          if (granted) break;
        }
        if (!granted) {
          nextWake = Math.min(nextWake, passWake);
          break;
        }
      }
    }
    if (Number.isFinite(nextWake))
      state.wake = this.clock.setTimeout(
        () => {
          delete state.wake;
          this.pump(scope, state);
        },
        Math.min(
          2_147_483_647,
          Math.max(1, Math.ceil(nextWake - this.clock.now())),
        ),
      );
  }

  private cancelWaiter(
    state: State,
    waiter: Waiter,
    error: NetworkBudgetError = new NetworkBudgetError(),
  ): void {
    if (!waiter.active) return;
    waiter.active = false;
    const index = state.queue.indexOf(waiter);
    if (index >= 0) state.queue.splice(index, 1);
    if (waiter.timeout !== undefined) this.clock.clearTimeout(waiter.timeout);
    waiter.signal?.removeEventListener("abort", waiter.abort!);
    waiter.reject(error);
    if (!state.queue.length && state.wake !== undefined) {
      this.clock.clearTimeout(state.wake);
      delete state.wake;
    }
  }

  private createPermit(
    scope: string,
    state: State,
    waiter: Waiter,
  ): BudgetPermit {
    let released = false;
    return {
      scope,
      host: waiter.host,
      limits: waiter.limits,
      consumeResponse: waiter.usage.consumeResponse,
      consumeRedirect: waiter.usage.consumeRedirect,
      consumeRetry: waiter.usage.consumeRetry,
      release: () => {
        if (released) return;
        released = true;
        state.active -= 1;
        const count = (this.hostActive.get(waiter.host) ?? 1) - 1;
        if (count === 0) this.hostActive.delete(waiter.host);
        else this.hostActive.set(waiter.host, count);
        for (const [queuedScope, queuedState] of this.states) {
          this.pump(queuedScope, queuedState);
        }
      },
    };
  }
}
