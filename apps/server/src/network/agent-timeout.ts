import type { AgentTransport } from "../agents/protocol.js";
import type { BudgetPermit } from "./budget.js";
import {
  NetworkHttpError,
  type AgentTransportOptions,
  type HttpRequestOptions,
} from "./http.js";

const DEFAULT_MAX_TIMEOUT_MS = 120_000;
const AGENT_MAX_TIMEOUT_MS = 600_000;
const AGENT_MAX_TIMEOUT_SYM = Symbol("agent-max-timeout-ms");

type MarkedHttpOptions = HttpRequestOptions & {
  readonly [AGENT_MAX_TIMEOUT_SYM]?: number;
};

function maxTimeoutOf(options: HttpRequestOptions): number {
  return (
    (options as MarkedHttpOptions)[AGENT_MAX_TIMEOUT_SYM] ??
    DEFAULT_MAX_TIMEOUT_MS
  );
}

/** Validate and attach the agent-only timeout ceiling (default/max 600s). */
export function resolveAgentMaxTimeout(maxTimeoutMs?: number): number {
  const cap = maxTimeoutMs ?? AGENT_MAX_TIMEOUT_MS;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > AGENT_MAX_TIMEOUT_MS)
    throw new NetworkHttpError("invalid-request");
  return cap;
}

function markAgentRequestOptions<T extends HttpRequestOptions>(
  options: T,
  maxTimeoutMs: number,
): T {
  return { ...options, [AGENT_MAX_TIMEOUT_SYM]: maxTimeoutMs };
}

/** Build redirect-capable HTTP options for an agent transport call. */
export function buildAgentRequestOptions(
  options: AgentTransportOptions,
  input: Parameters<AgentTransport>[0],
  maxTimeoutMs: number,
): HttpRequestOptions & {
  readonly maxRedirects?: number;
  readonly maxRetries?: number;
  readonly retryRateLimited?: boolean;
  readonly allowRedirect?: (from: URL, to: URL) => boolean;
} {
  return markAgentRequestOptions(
    {
      ...(input.method !== undefined ? { method: input.method } : {}),
      ...(input.timeout_ms !== undefined
        ? { timeoutMs: input.timeout_ms }
        : {}),
      ...(input.timeout_mode === undefined
        ? {}
        : { timeoutMode: input.timeout_mode }),
      ...(options.queueTimeoutMs !== undefined
        ? { queueTimeoutMs: options.queueTimeoutMs }
        : {}),
      maxResponseBytes: options.limits.maxResponseBytes,
      headers: input.headers,
      ...(input.credential_query
        ? { credentialQuery: input.credential_query }
        : {}),
      body: input.body,
      ...(input.onDispatched ? { onDispatched: input.onDispatched } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(options.egress ? { egress: options.egress } : {}),
      ...(options.connection ? { connection: options.connection } : {}),
      ...(options.maxRedirects !== undefined
        ? { maxRedirects: options.maxRedirects }
        : {}),
      ...(options.maxRetries !== undefined
        ? { maxRetries: options.maxRetries }
        : {}),
      ...(input.retry_rate_limited === undefined
        ? {}
        : { retryRateLimited: input.retry_rate_limited }),
      ...(options.allowRedirect
        ? { allowRedirect: options.allowRedirect }
        : {}),
      budget: {
        coordinator: options.coordinator,
        scope: options.scope,
        limits: options.limits,
        ...(options.resolveAccess
          ? { resolveAccess: options.resolveAccess }
          : {}),
      },
    },
    maxTimeoutMs,
  );
}

/** Propagate the internal agent timeout cap across redirect/retry hops. */
export function inheritAgentMaxTimeout(
  source: HttpRequestOptions,
  target: HttpRequestOptions,
): HttpRequestOptions {
  const cap = (source as MarkedHttpOptions)[AGENT_MAX_TIMEOUT_SYM];
  return cap === undefined ? target : markAgentRequestOptions(target, cap);
}

/** Validate per-request timeout and optional idle queue timeout bounds. */
export function areTimeoutsValid(
  timeout: number,
  options: HttpRequestOptions,
): boolean {
  const maxTimeoutMs = maxTimeoutOf(options);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > maxTimeoutMs)
    return false;
  if (
    options.queueTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.queueTimeoutMs) ||
      options.queueTimeoutMs < 1 ||
      options.queueTimeoutMs > AGENT_MAX_TIMEOUT_MS)
  )
    return false;
  return true;
}

/** Clamp TCP/TLS connect handshake timeout to the connection layer's 120s max. */
export function clampConnectTimeoutMs(remainingMs: number): number {
  return Math.min(remainingMs, DEFAULT_MAX_TIMEOUT_MS);
}

/**
 * Acquire a network budget permit, applying a bounded queue wait (default 600s)
 * in idle mode so stalled queues fail with `NetworkHttpError("timeout")`.
 */
export async function acquireHttpBudgetPermit(
  budget: NonNullable<HttpRequestOptions["budget"]>,
  hostname: string,
  options: HttpRequestOptions,
  remaining: () => number,
  signal?: AbortSignal,
): Promise<BudgetPermit> {
  if (options.timeoutMode !== "idle") {
    return budget.coordinator.acquire(budget.scope, hostname, budget.limits, {
      timeoutMs: remaining(),
      ...(signal ? { signal } : {}),
      ...(budget.usage ? { usage: budget.usage } : {}),
    });
  }
  const queueTimeoutMs = options.queueTimeoutMs ?? AGENT_MAX_TIMEOUT_MS;
  const queueLimit = new AbortController();
  const timer = setTimeout(() => queueLimit.abort(), queueTimeoutMs);
  const acquireSignal = signal
    ? AbortSignal.any([signal, queueLimit.signal])
    : queueLimit.signal;
  try {
    return await budget.coordinator.acquire(
      budget.scope,
      hostname,
      budget.limits,
      {
        signal: acquireSignal,
        ...(budget.usage ? { usage: budget.usage } : {}),
      },
    );
  } catch (error) {
    if (queueLimit.signal.aborted && !signal?.aborted)
      throw new NetworkHttpError("timeout", { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
