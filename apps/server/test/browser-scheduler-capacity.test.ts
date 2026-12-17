import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseDurableCandidate, sha256 } from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { parseConfiguration } from "../src/configuration/index.js";
import { BrowserArticleScheduler } from "../src/entry/browser-scheduler.js";
import {
  BrowserArticleClock,
  type BrowserArticleCloseOutcome,
  type BrowserArticleExecution,
  type BrowserArticleSessionIdentity,
  type BrowserArticleSessionPhase,
  type BrowserArticleStepResult,
} from "../src/browser/article-session.js";
import {
  browserRefused,
  type BrowserDeliveryRequest,
} from "../src/browser/boundary.js";
import type {
  PortalResourceGate,
  PortalResourcePool,
} from "../src/application/portal-gate.js";
import { PortalResourceCoordinator } from "../src/workbench/portal-resources.js";

afterEach(() => vi.useRealTimers());

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeRequest(
  id: string,
  host = id,
  signal = new AbortController().signal,
): BrowserDeliveryRequest {
  return {
    literature_id: id,
    identifier: `doi:10.1000/${id}`,
    version: "published",
    start_url: `https://${host}.test/article`,
    metadata_snapshot: {
      revision: 1,
      sha256: parseDurableCandidate({
        capture: null,
        source_name: "browser",
        source_record_id: null,
        transfer_id: "fixture",
        state: "durable-ready",
        reference: `.candidates/${"a".repeat(64)}.bin`,
        sha256: "a".repeat(64),
        size_bytes: 1,
      }).sha256,
    },
    signal,
    operation_id: "capacity-fixture",
    generation: 1,
  };
}

/** Class-based execution matching BrowserArticleFlowDriver's prototype methods. */
class FakeArticleExecution implements BrowserArticleExecution {
  readonly identity: BrowserArticleSessionIdentity;
  readonly session_id: string;
  readonly clock = new BrowserArticleClock();
  private phaseValue: BrowserArticleSessionPhase = "ready";
  private closePromise?: Promise<void>;

  constructor(
    input: BrowserDeliveryRequest,
    private readonly onStep: () => Promise<BrowserArticleStepResult>,
    private readonly onClose: (
      outcome: BrowserArticleCloseOutcome,
    ) => Promise<void> = async () => undefined,
  ) {
    this.identity = input.session_identity!;
    this.session_id = input.session_identity!.session_id;
  }

  phase(): BrowserArticleSessionPhase {
    return this.phaseValue;
  }

  step(): Promise<BrowserArticleStepResult> {
    return this.onStep();
  }

  async changed(): Promise<void> {}
  transferStarted(): void {}
  transferCompleted(): void {}
  transferFailed(): void {}
  candidateReady(): void {}
  candidateRejected(): void {}
  setNetworkAccess(): void {}
  controlEpochChanged(): void {}
  cancel(): void {}
  rateLimited(): void {}

  close(outcome: BrowserArticleCloseOutcome): Promise<void> {
    this.phaseValue = "closed";
    this.closePromise ??= this.onClose(outcome);
    return this.closePromise;
  }
}

function gateFromCoordinator(
  coordinator: PortalResourceCoordinator,
  accountId = "acct-1",
): PortalResourceGate {
  let seq = 0;
  return {
    acquire: async (pool: PortalResourcePool, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error("portal-resource-cancelled");
      const requestId = `req-${++seq}`;
      const onAbort = () => {
        coordinator.cancel("worker-1", requestId);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const leaseId = await coordinator.acquire({
          ownerKey: "worker-1",
          accountId,
          pool,
          requestId,
        });
        return {
          pool,
          lease_id: leaseId,
          release: () => {
            coordinator.release("worker-1", leaseId);
          },
        };
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

it("releases wrapped portal leases when attached sessions finish via candidate delivery and agent stop with unsettled tool calls, allowing a third article to open and step", async () => {
  const coordinator = new PortalResourceCoordinator({
    limits: { browser: 2 },
  });
  const gate = gateFromCoordinator(coordinator);
  const scheduler = new BrowserArticleScheduler({
    sessions: 5,
    workers: 2,
    platform_cooldown_ms: 0,
    lifetime_ms: 400,
  });
  const candidate = parseDurableCandidate({
    capture: null,
    source_name: "browser",
    source_record_id: null,
    transfer_id: "browser-cand-1",
    state: "durable-ready",
    reference: `.candidates/${"b".repeat(64)}.bin`,
    sha256: "b".repeat(64),
    size_bytes: 128,
  });

  const bothStepping = { a: deferred(), b: deferred() };
  const releaseSteps = deferred();
  const unsettledToolA = deferred();
  const unsettledToolB = deferred();
  let thirdOpened = false;
  let thirdStepped = false;

  // Mirrors application.ts portalGate wrapper + onSession -> scheduler.attach(inner).
  const openWithPortalGate = async (input: BrowserDeliveryRequest) => {
    const lease = await gate.acquire("browser", input.signal);
    let released = false;
    const releaseLease = () => {
      if (released) return;
      released = true;
      lease.release();
    };
    try {
      let inner!: FakeArticleExecution;
      if (input.literature_id === "lit-1") {
        inner = new FakeArticleExecution(
          input,
          async () => {
            bothStepping.a.resolve();
            await releaseSteps.promise;
            // Tool call is still unsettled when candidate is delivered.
            return {
              kind: "candidate",
              candidate,
              accepted: true,
              lease: inner,
            };
          },
          async () => {
            // Closing aborts/settles the unsettled tool call.
            unsettledToolA.resolve();
            await unsettledToolA.promise;
          },
        );
      } else if (input.literature_id === "lit-2") {
        inner = new FakeArticleExecution(
          input,
          async () => {
            bothStepping.b.resolve();
            await releaseSteps.promise;
            // Tool call is still unsettled when agent stop ends the step.
            return {
              kind: "terminal",
              result: browserRefused(
                "browser-agent-no-viable-path",
                "Agent stopped with no viable path.",
              ),
            };
          },
          async () => {
            unsettledToolB.resolve();
            await unsettledToolB.promise;
          },
        );
      } else {
        thirdOpened = true;
        inner = new FakeArticleExecution(input, async () => {
          thirdStepped = true;
          return { kind: "terminal", result: { kind: "exhausted" } };
        });
      }
      // Production article-flow calls onSession -> scheduler.attach(inner) before open returns.
      scheduler.attach(inner, input.signal);
      return new Proxy(inner, {
        get(target, prop) {
          if (prop === "close") {
            return async (outcome: BrowserArticleCloseOutcome) => {
              try {
                return await target.close(outcome);
              } finally {
                releaseLease();
              }
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    } catch (error) {
      releaseLease();
      throw error;
    }
  };

  try {
    const firstPromise = scheduler.deliver(
      makeRequest("lit-1", "pub-a"),
      openWithPortalGate,
    );
    const secondPromise = scheduler.deliver(
      makeRequest("lit-2", "pub-b"),
      openWithPortalGate,
    );
    await Promise.all([bothStepping.a.promise, bothStepping.b.promise]);
    expect(coordinator.snapshot().pools.browser.active).toBe(2);

    releaseSteps.resolve();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.kind).toBe("delivered");
    expect(second).toMatchObject({
      kind: "refused",
      code: "browser-agent-no-viable-path",
    });
    if (first.kind !== "delivered") throw new Error("expected delivered");
    await first.lease!.close({
      kind: "published",
      receipt_id: "receipt-lit-1",
    });

    await vi.waitFor(() => {
      expect(scheduler.snapshot()).toEqual({
        sessions: 0,
        queued: 0,
        workers: 0,
        platform_active: 0,
      });
    });

    // Submit a 3rd article immediately: before the fix, the 2 leaked portal leases
    // leave it stuck in portalGate.acquire until lifetime_ms expires without opening.
    const third = await scheduler.deliver(
      makeRequest("lit-3", "pub-c"),
      openWithPortalGate,
    );
    expect(thirdOpened).toBe(true);
    expect(thirdStepped).toBe(true);
    expect(third).toEqual({ kind: "exhausted" });
    expect(coordinator.snapshot().pools.browser.active).toBe(0);
    await vi.waitFor(() => {
      expect(scheduler.snapshot()).toEqual({
        sessions: 0,
        queued: 0,
        workers: 0,
        platform_active: 0,
      });
    });
  } finally {
    await scheduler.close();
    coordinator.close();
  }
}, 20_000);

it("preserves class-based execution methods and releases portal browser leases through createApplication openArticle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-browser-cap-"));
  const coordinator = new PortalResourceCoordinator({
    limits: { browser: 2 },
  });
  const gate = gateFromCoordinator(coordinator);
  const candidate = parseDurableCandidate({
    capture: null,
    source_name: "browser",
    source_record_id: null,
    transfer_id: "app-cand-1",
    state: "durable-ready",
    reference: `.candidates/${"c".repeat(64)}.bin`,
    sha256: "c".repeat(64),
    size_bytes: 64,
  });
  let thirdStepped = false;
  const app = await createApplication(dir, {
    portalGate: gate,
    browserAdmitNavigation: async (url) => url,
    browserHost: () => ({
      deliverCandidate: async () => ({ kind: "exhausted" }),
      openArticle: async (input) => {
        const exec: FakeArticleExecution = new FakeArticleExecution(
          input,
          async () => {
            if (input.literature_id === "00000000-0000-0000-0000-000000000001")
              return {
                kind: "candidate",
                candidate,
                accepted: true,
                lease: exec,
              };
            if (input.literature_id === "00000000-0000-0000-0000-000000000002")
              return {
                kind: "terminal",
                result: browserRefused(
                  "browser-agent-no-viable-path",
                  "Agent stopped.",
                ),
              };
            thirdStepped = true;
            return { kind: "terminal", result: { kind: "exhausted" } };
          },
        );
        return exec;
      },
      close: async () => undefined,
    }),
    configurationSnapshot: {
      revision: "missing",
      configuration: parseConfiguration(
        '[browser]\nenabled = true\nprofile = "default"\n',
      ),
      services: { parsing: "system", agents: "system" },
    },
    indexRefreshIntervalMs: null,
  });
  try {
    const host = app.browserHost();
    expect(host).not.toBeNull();
    const metaSha = await sha256(new TextEncoder().encode("meta"));
    const mkReq = (
      suffix: string,
      hostName: string,
    ): BrowserDeliveryRequest => ({
      literature_id: `00000000-0000-0000-0000-00000000000${suffix}`,
      identifier: `doi:10.5555/cap-${suffix}`,
      version: "published",
      start_url: `https://${hostName}.test/paper`,
      metadata_snapshot: { revision: 1, sha256: metaSha },
      signal: new AbortController().signal,
    });
    const [r1, r2] = await Promise.all([
      host!.deliverCandidate(mkReq("1", "host-a")),
      host!.deliverCandidate(mkReq("2", "host-b")),
    ]);
    expect(r1.kind).toBe("delivered");
    expect(r2).toMatchObject({
      kind: "refused",
      code: "browser-agent-no-viable-path",
    });
    if (r1.kind !== "delivered") throw new Error("expected delivered");
    await r1.lease!.close({ kind: "published", receipt_id: "r-app-1" });
    expect(coordinator.snapshot().pools.browser.active).toBe(0);

    const r3 = await host!.deliverCandidate(mkReq("3", "host-c"));
    expect(thirdStepped).toBe(true);
    expect(r3).toEqual({ kind: "exhausted" });
    expect(coordinator.snapshot().pools.browser.active).toBe(0);
  } finally {
    await app.close();
    coordinator.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

it("returns all capacity on cancel, lifetime expiry, and abort racing platforms.acquire in open()", async () => {
  vi.useFakeTimers();
  const scheduler = new BrowserArticleScheduler({
    sessions: 2,
    workers: 2,
    platform_cooldown_ms: 0,
    lifetime_ms: 1_000,
  });
  try {
    // 1) Abort racing right after pump() calls open() -> platforms.acquire() resolves synchronously.
    const abortCtrl = new AbortController();
    const openCalled = vi.fn(
      async (input: BrowserDeliveryRequest) =>
        new FakeArticleExecution(input, async () => ({
          kind: "terminal",
          result: { kind: "exhausted" },
        })),
    );
    const raceTicket = scheduler.deliver(
      makeRequest("race-cancel", "same-pub", abortCtrl.signal),
      openCalled,
    );
    // Flush queueMicrotask so pump() calls open() -> platforms.acquire() resolves, then abort before open() continuation runs.
    queueMicrotask(() => abortCtrl.abort());
    await vi.advanceTimersByTimeAsync(0);
    expect(await raceTicket).toMatchObject({
      kind: "refused",
      code: "browser-flow-cancelled",
    });
    expect(scheduler.snapshot()).toEqual({
      sessions: 0,
      queued: 0,
      workers: 0,
      platform_active: 0,
    });

    // 2) Lifetime expiry releases session, worker, and platform lease.
    const neverSettles = deferred<BrowserArticleStepResult>();
    const lifetimeTicket = scheduler.deliver(
      makeRequest("lifetime-item", "same-pub"),
      async (input) => {
        const exec = new FakeArticleExecution(input, async () => {
          input.signal.addEventListener(
            "abort",
            () =>
              neverSettles.resolve({
                kind: "terminal",
                result: { kind: "exhausted" },
              }),
            { once: true },
          );
          return neverSettles.promise;
        });
        scheduler.attach(exec, input.signal);
        return exec;
      },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await lifetimeTicket).toMatchObject({
      kind: "refused",
      code: "browser-session-lifetime",
    });
    expect(scheduler.snapshot()).toEqual({
      sessions: 0,
      queued: 0,
      workers: 0,
      platform_active: 0,
    });

    // 3) Next article on the exact same platform opens and finishes immediately.
    const next = await scheduler.deliver(
      makeRequest("after-expiry", "same-pub"),
      async (input) =>
        new FakeArticleExecution(input, async () => ({
          kind: "terminal",
          result: { kind: "exhausted" },
        })),
    );
    expect(next).toEqual({ kind: "exhausted" });
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.snapshot()).toEqual({
      sessions: 0,
      queued: 0,
      workers: 0,
      platform_active: 0,
    });
  } finally {
    await scheduler.close();
  }
});
