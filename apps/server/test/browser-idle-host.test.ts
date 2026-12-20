import { describe, expect, it, vi } from "vitest";
import { parseLiteratureId, type Sha256 } from "@sciretriever/contracts";
import type { BrowserDeliveryRequest } from "../src/browser/boundary.js";
import { BrowserHostError } from "../src/browser/host.js";
import {
  BROWSER_HOST_IDLE_TIMEOUT_MS,
  createProductionBrowserHostFactory,
} from "../src/browser/production-host.js";

function sampleRequest(): BrowserDeliveryRequest {
  return {
    literature_id: parseLiteratureId("00000000-0000-4000-8000-000000000001"),
    identifier: "doi:10.5555/idle-1",
    version: "published",
    operation_id: "op-idle-1",
    generation: 1,
    start_url: "https://example.test/paper",
    metadata_snapshot: { revision: 1, sha256: "a".repeat(64) as Sha256 },
    signal: new AbortController().signal,
  };
}

describe("production BrowserHost idle auto-close (2-D9 & 2-B26)", () => {
  it("exposes a 5-minute default idle timeout and omits removed applyAction (2-B26)", () => {
    expect(BROWSER_HOST_IDLE_TIMEOUT_MS).toBe(5 * 60 * 1000);
    const factory = createProductionBrowserHostFactory({
      runtime: undefined,
      admitNavigation: (url) => url,
      host_seam: () => ({
        start: async () => {},
        openPage: async () => {
          throw new Error("unused");
        },
        close: async () => {},
      }),
    });
    const session = factory({ profile: "/tmp/sciretriever-unused-profile" });
    expect(session).not.toBeNull();
    expect("applyAction" in session!).toBe(false);
  });

  it("closes an idle BrowserHost after the timeout and opens a fresh host on the next use without interrupting active pages", async () => {
    vi.useFakeTimers();
    try {
      let hostId = 0;
      const events: string[] = [];
      let releaseClose: (() => void) | null = null;
      let holdNextClose = false;
      const openPageHandles: { close: () => Promise<void> }[] = [];

      const factory = createProductionBrowserHostFactory({
        runtime: undefined,
        admitNavigation: (url) => url,
        idleTimeoutMs: 5_000,
        host_seam: () => {
          const id = ++hostId;
          events.push(`create:${id}`);
          return {
            start: async () => {
              events.push(`start:${id}`);
            },
            openPage: async () => {
              events.push(`openPage:${id}`);
              return {
                id: `page-${id}`,
                close: async () => {
                  events.push(`pageClose:${id}`);
                },
                title: async () => "Synthetic Paper",
                url: () => "https://example.test/paper",
                snapshot: async () => {
                  throw new Error("unused");
                },
                apply: async () => undefined,
              };
            },
            close: async () => {
              events.push(`hostCloseStart:${id}`);
              if (holdNextClose) {
                holdNextClose = false;
                await new Promise<void>((resolve) => {
                  releaseClose = resolve;
                });
              }
              events.push(`hostCloseEnd:${id}`);
            },
          };
        },
        article_flow_factory: (pages) => ({
          deliver: async (request) => {
            const handle = await pages.openPage(request);
            openPageHandles.push(handle);
            return {
              kind: "refused",
              code: "browser-flow-unavailable",
              reason: "synthetic",
              retryable: false,
            };
          },
        }),
      });

      const session = factory({ profile: "/tmp/sciretriever-idle-profile" })!;
      expect(events).toEqual(["create:1"]);

      // 1. Page is active: advancing way past idleTimeoutMs must NOT close host 1.
      await session.deliverCandidate(sampleRequest());
      expect(openPageHandles).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(events).not.toContain("hostCloseStart:1");

      // 2. Page closes, then another request arrives BEFORE idleTimeoutMs -> reuses warm host 1.
      await openPageHandles.shift()!.close();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(events).not.toContain("hostCloseStart:1");
      await session.deliverCandidate(sampleRequest());
      expect(events).not.toContain("create:2");
      expect(events).not.toContain("hostCloseStart:1");

      // 3. Page closes and full idleTimeoutMs elapses -> host 1 closes automatically.
      await openPageHandles.shift()!.close();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events).toContain("hostCloseEnd:1");

      // 4. Next request after idle close transparently creates and starts host 2.
      await session.deliverCandidate(sampleRequest());
      expect(events).toContain("create:2");
      expect(events).toContain("start:2");
      expect(events).toContain("openPage:2");

      // 5. Request arriving WHILE idle close of host 2 is draining waits for close before starting host 3.
      holdNextClose = true;
      await openPageHandles.shift()!.close();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events).toContain("hostCloseStart:2");
      expect(events).not.toContain("hostCloseEnd:2");

      const pendingDelivery = session.deliverCandidate(sampleRequest());
      await Promise.resolve();
      expect(events).not.toContain("create:3");

      releaseClose!();
      await pendingDelivery;
      expect(events.indexOf("hostCloseEnd:2")).toBeLessThan(
        events.indexOf("create:3"),
      );
      expect(events).toContain("start:3");

      // 6. Permanent close releases host 3 and refuses subsequent page opens.
      await openPageHandles.shift()!.close();
      await session.close();
      expect(events).toContain("hostCloseEnd:3");
      await expect(
        session.deliverCandidate(sampleRequest()),
      ).rejects.toBeInstanceOf(BrowserHostError);
    } finally {
      vi.useRealTimers();
    }
  });
});
