import { ContractValidationError } from "./index.js";

function fail(): never {
  throw new ContractValidationError();
}
function record(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const r = value as Record<string, unknown>;
  if (Object.keys(r).sort().join(",") !== [...keys].sort().join(",")) fail();
  return r;
}
function bool(value: unknown): boolean {
  if (typeof value !== "boolean") fail();
  return value;
}
function number(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > max
  )
    fail();
  return value;
}
function list<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) fail();
  return value.map(parse);
}

/** One rate-limit wait during an archive attempt; counts and delays only (ADR 0047 §4). */
export interface ArchiveRateLimitRetry {
  readonly page_index: number;
  readonly retry_after_ms: number | null;
  readonly wait_ms: number;
  readonly concurrency_before: number;
  readonly concurrency_after: number;
}
export interface ArchiveModelUsage {
  readonly calls: number;
  readonly compaction_calls: number;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cached_input_tokens?: number | null;
  readonly cache_write_tokens?: number | null;
  readonly usage_complete: boolean;
  readonly elapsed_ms: number;
  /** Absent on historical attempts and attempts without throttling. */
  readonly rate_limits?: readonly ArchiveRateLimitRetry[];
}
export function parseArchiveModelUsage(v: unknown): ArchiveModelUsage {
  const hasRateLimits =
    !!v && typeof v === "object" && Object.hasOwn(v, "rate_limits");
  const hasCachedInput =
    !!v && typeof v === "object" && Object.hasOwn(v, "cached_input_tokens");
  const hasCacheWrite =
    !!v && typeof v === "object" && Object.hasOwn(v, "cache_write_tokens");
  const r = record(v, [
    "calls",
    "compaction_calls",
    "input_tokens",
    "output_tokens",
    "usage_complete",
    "elapsed_ms",
    ...(hasCachedInput ? ["cached_input_tokens"] : []),
    ...(hasCacheWrite ? ["cache_write_tokens"] : []),
    ...(hasRateLimits ? ["rate_limits"] : []),
  ]);
  const calls = number(r.calls),
    compaction_calls = number(r.compaction_calls),
    usage_complete = bool(r.usage_complete);
  const input_tokens = r.input_tokens === null ? null : number(r.input_tokens),
    output_tokens = r.output_tokens === null ? null : number(r.output_tokens);
  const cached_input_tokens = hasCachedInput
    ? r.cached_input_tokens === null
      ? null
      : number(r.cached_input_tokens)
    : undefined;
  const cache_write_tokens = hasCacheWrite
    ? r.cache_write_tokens === null
      ? null
      : number(r.cache_write_tokens)
    : undefined;
  if (
    compaction_calls > calls ||
    (usage_complete && (input_tokens === null || output_tokens === null))
  )
    fail();
  return {
    calls,
    compaction_calls,
    input_tokens,
    output_tokens,
    ...(cached_input_tokens !== undefined ? { cached_input_tokens } : {}),
    ...(cache_write_tokens !== undefined ? { cache_write_tokens } : {}),
    usage_complete,
    elapsed_ms: number(r.elapsed_ms),
    ...(hasRateLimits
      ? {
          rate_limits: list(r.rate_limits, (value) => {
            const q = record(value, [
              "page_index",
              "retry_after_ms",
              "wait_ms",
              "concurrency_before",
              "concurrency_after",
            ]);
            const before = number(q.concurrency_before, 8),
              after = number(q.concurrency_after, 8);
            if (before < 1 || after !== Math.max(1, before - 1)) fail();
            return {
              page_index: number(q.page_index, 9999),
              retry_after_ms:
                q.retry_after_ms === null
                  ? null
                  : number(q.retry_after_ms, 120000),
              wait_ms: number(q.wait_ms),
              concurrency_before: before,
              concurrency_after: after,
            };
          }),
        }
      : {}),
  };
}
