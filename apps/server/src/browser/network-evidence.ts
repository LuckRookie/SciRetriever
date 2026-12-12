import type { BrowserProtocol } from "./cdp.js";

/**
 * Waits, at most `ms`, until a target reports network request `network` (its
 * `${session}\n${network}` key in `documents`). CDP does not order a target's
 * Network events before the root Fetch pause of the same request, and a busy
 * host delivers them later: a paused request that needs its loader waits for
 * its own evidence rather than being blocked.
 */
export function reported(
  protocol: BrowserProtocol,
  documents: ReadonlyMap<string, unknown>,
  network: string,
  ms = 1000,
): Promise<void> {
  if ([...documents.keys()].some((key) => key.endsWith(`\n${network}`)))
    return Promise.resolve();
  return new Promise((resolve) => {
    // Resumes after this event's dispatch, when the owner has recorded it.
    const remove = protocol.on("Network.requestWillBeSent", ({ params }) => {
      if (params.requestId === network) done();
    });
    const done = () => {
      clearTimeout(timer);
      remove();
      resolve();
    };
    const timer = setTimeout(done, ms);
  });
}
