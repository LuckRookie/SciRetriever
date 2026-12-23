/** A library that is restarting asks to be tried again; how long to wait and what counts. */
const RESTART_RETRY_DEFAULT_MS = 3000;
const RESTART_RETRY_MAX_MS = 60_000;

export function parseRetryAfterMs(header: string | null): number {
  const trimmed = header?.trim();
  if (!trimmed) return RESTART_RETRY_DEFAULT_MS;
  const raw = /^\d+(?:\.\d+)?$/u.test(trimmed)
    ? Math.round(Number(trimmed) * 1000)
    : Date.parse(trimmed) - Date.now();
  return Number.isFinite(raw)
    ? Math.min(RESTART_RETRY_MAX_MS, Math.max(0, raw))
    : RESTART_RETRY_DEFAULT_MS;
}

export function waitForRetry(
  ms: number,
  signal?: AbortSignal | null,
): Promise<void> {
  const abortError = () =>
    signal?.reason ?? new DOMException("Aborted", "AbortError");
  if (signal?.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => (clearTimeout(timer), reject(abortError()));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Whether the restart alone refused this before any of it ran. Only a
 * configuration request is refused whole as the library is about to restart
 * for the save before it.
 */
export async function isLibraryRestarting(
  response: Response,
  pathname = "",
): Promise<boolean> {
  if (![409, 503].includes(response.status)) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown } | null;
  return (
    body?.code === "library-restarting" ||
    (body?.code === "configuration-apply-busy" &&
      pathname.startsWith("/api/configuration/"))
  );
}

export async function requestClientWithRetry(
  signal: AbortSignal,
): Promise<Response> {
  const send = () =>
    fetch("/api/clients", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workbench-Init": "1" },
      body: "{}",
      signal,
    });
  const first = await send();
  if (!(await isLibraryRestarting(first))) return first;
  await waitForRetry(
    parseRetryAfterMs(first.headers.get("Retry-After")),
    signal,
  );
  return send();
}
