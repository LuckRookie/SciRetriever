import { createLogger } from "../logging/index.js";

const log = createLogger("web.portal");

/** Waits until a queue kept as a promise chain is empty, at most this long. */
export async function drainTail(
  tail: () => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = tail();
    const remaining = Math.max(0, deadline - Date.now());
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      current,
      new Promise<void>((done) => {
        timer = setTimeout(() => {
          timedOut = true;
          done();
        }, remaining);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) {
      log.warn("usage-drain-timeout", { timeout_ms: timeoutMs });
      return;
    }
    if (tail() === current) return;
  }
}
