import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseLiterature,
  parseLiteratureId,
  parseMetaLiteratureId,
  type AcquisitionAttempt,
  type LiteratureId,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { BROWSER_ROUTE_NAME } from "../src/acquisition/assembly.js";
import type { AcquisitionSourcePort } from "../src/acquisition/ports.js";
import { safeLocator } from "../src/acquisition/sources/locators.js";
import {
  downloadPdfCandidate,
  PublicAcquisitionRegistry,
} from "../src/acquisition/sources/public.js";
import {
  BrowserArticleClock,
  type BrowserArticleExecution,
  type BrowserArticleSessionIdentity,
} from "../src/browser/article-session.js";
import type {
  BrowserDeliveryRequest,
  BrowserSessionHost,
} from "../src/browser/boundary.js";
import { BrowserArticleScheduler } from "../src/entry/browser-scheduler.js";
import { DatabaseCompletionService } from "../src/entry/database-completion.js";
import { EntryPdfAcquisitionService } from "../src/entry/pdf-acquisition.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";

const id = (n: number): LiteratureId =>
  parseLiteratureId(
    `00000000-0000-4000-9000-${String(90_000 + n).padStart(12, "0")}`,
  );

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function pdfBytes(tag: string): Uint8Array {
  return Buffer.concat([
    Buffer.from(workbenchPdf()),
    Buffer.from(`\n%${tag}\n`),
  ]);
}

function fakeExecution(
  request: BrowserDeliveryRequest,
  stepImpl: () => ReturnType<BrowserArticleExecution["step"]>,
): BrowserArticleExecution {
  const identity = request.session_identity!;
  const clock = new BrowserArticleClock();
  let closed = false;
  return {
    session_id: identity.session_id,
    identity,
    clock,
    phase: () => (closed ? "closed" : "ready"),
    step: stepImpl,
    changed: (signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    transferStarted: () => undefined,
    transferCompleted: () => undefined,
    transferFailed: () => undefined,
    candidateReady: () => undefined,
    candidateRejected: () => undefined,
    setNetworkAccess: () => undefined,
    controlEpochChanged: () => undefined,
    cancel: () => {
      closed = true;
    },
    rateLimited: () => undefined,
    close: async () => {
      closed = true;
    },
  };
}

function abortableExecution(
  request: BrowserDeliveryRequest,
): BrowserArticleExecution {
  return fakeExecution(
    request,
    () =>
      new Promise((resolve) => {
        const done = () =>
          resolve({
            kind: "terminal",
            result: {
              kind: "refused",
              code: "browser-flow-cancelled",
              reason: "cancelled",
              retryable: false,
            },
          });
        if (request.signal.aborted) done();
        else request.signal.addEventListener("abort", done, { once: true });
      }),
  );
}

function browserRequest(
  n: number,
  signal: AbortSignal,
): BrowserDeliveryRequest {
  return {
    literature_id: id(n),
    identifier: `doi:10.1000/browser-last-${n}`,
    version: "published",
    start_url: `https://publisher-${n}.example/article/${n}`,
    start_urls: [`https://publisher-${n}.example/article/${n}`],
    metadata_snapshot: {
      revision: 1,
      sha256: "a".repeat(
        64,
      ) as BrowserDeliveryRequest["metadata_snapshot"]["sha256"],
    },
    signal,
    generation: 0,
    operation_id: "op-lifetime",
  };
}

async function createBatchFixture(count: number) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-browser-last-"));
  const app = await createApplication(home, {});
  const ids = Array.from({ length: count }, (_, idx) => id(idx));
  for (let i = 0; i < count; i += 1) {
    await app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: ids[i]!,
        meta_literature_id: parseMetaLiteratureId(randomUUID()),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: `Batch Paper ${i}`,
          identifiers: [{ namespace: "doi", value: `10.1000/batch.${i}` }],
        },
      }),
    );
  }
  const downloadBrowserPdf = (
    literatureId: string,
    sessionId: string,
    transferId: string,
    url: string,
  ) =>
    downloadPdfCandidate(
      safeLocator("browser", url),
      {
        request: async () => ({
          status: 200,
          headers: [["content-type", "application/pdf"]],
          body: pdfBytes(transferId),
        }),
      },
      {
        collector: app.execution!.transfers,
        transfer_id: transferId,
        capture: {
          session_id: sessionId,
          article_id: literatureId,
          page_id: "fixture-page",
          document_generation: 0,
          source_url: url,
          captured_at: new Date().toISOString(),
        },
      },
    );
  const createAcquisition = (options: {
    fastSource: AcquisitionSourcePort;
    scheduler?: BrowserArticleScheduler;
    host: BrowserSessionHost;
  }) =>
    new EntryPdfAcquisitionService({
      registry: new PublicAcquisitionRegistry(
        [
          options.fastSource,
          {
            source_name: BROWSER_ROUTE_NAME,
            ready: true,
            discover: async () => [],
          },
        ],
        [options.fastSource.source_name, BROWSER_ROUTE_NAME],
      ),
      network_budget: app.networkBudget,
      transfers: app.execution!.transfers,
      acceptance: app.execution!.acceptance,
      resolve_doi_landing: async () => null,
      ...(options.scheduler ? { browser_scheduler: options.scheduler } : {}),
      browser_host: () => options.host,
    });
  const createCompletion = (
    acquisition: EntryPdfAcquisitionService,
    maxConcurrency: number,
  ) =>
    new DatabaseCompletionService({
      library: app.library,
      database: app.database,
      writes: app.writes,
      completion: null,
      acquisition,
      max_concurrency: maxConcurrency,
    });
  return {
    app,
    ids,
    downloadBrowserPdf,
    createAcquisition,
    createCompletion,
    close: async () => {
      await app.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Browser-last batch acquisition and page-open lifetime", () => {
  it("yields fast slots on Browser escalation so fast targets settle before slow Browser, preserving frozen order and single settlement", async () => {
    const env = await createBatchFixture(10);
    const browserIds = new Set(env.ids.slice(0, 4));
    const fastIds = env.ids.slice(4);
    const slowBrowserGate = deferred();
    // Scramble fast-channel finish order among the first 4 targets: [2, 0, 3, 1].
    const releaseFastMiss = [deferred(), deferred(), deferred(), deferred()];
    const fastEntered = [deferred(), deferred(), deferred(), deferred()];
    const queuedInBrowser: string[] = [];
    const settledCounts = new Map<string, number>();
    const fastCompleted = new Set<string>();
    const escalated = new Set<string>();

    const scheduler = new BrowserArticleScheduler({
      sessions: 4,
      workers: 2,
      platform_cooldown_ms: 0,
      onQueued: (identity: BrowserArticleSessionIdentity) => {
        queuedInBrowser.push(identity.literature_id);
      },
    });
    const acquisition = env.createAcquisition({
      scheduler,
      fastSource: {
        source_name: "fixture-fast",
        acquisition_tier: "authorized-api",
        acquisition_stage: "publisher-api",
        ready: true,
        async discover(request) {
          const doi = request.identifiers.find(
            (item) => item.namespace === "doi",
          )?.value;
          const index = Number(doi?.split(".").at(-1));
          if (index < 4) {
            fastEntered[index]!.resolve();
            await releaseFastMiss[index]!.promise;
            return [];
          }
          return [
            safeLocator(
              "fixture-fast",
              `https://fast.example/paper-${index}.pdf`,
            ),
          ];
        },
        async download_candidate(candidate) {
          return {
            kind: "download",
            locator: {
              namespace: "doi",
              value: candidate.source_record_id ?? candidate.locator,
              declared_media_type: "application/pdf",
              source_record_id: candidate.source_record_id ?? candidate.locator,
            },
            bytes: pdfBytes(candidate.locator),
            media_type: "application/pdf",
            safe_source_url: candidate.locator,
            entitlement: "granted",
          };
        },
      },
      host: {
        deliverCandidate: async () => {
          throw new Error("expected openArticle scheduler path");
        },
        openArticle: async (request) =>
          fakeExecution(request, async () => {
            await slowBrowserGate.promise;
            const candidate = await env.downloadBrowserPdf(
              request.literature_id,
              request.session_identity!.session_id,
              `browser-${request.literature_id}`,
              `https://browser.example/${request.literature_id}.pdf`,
            );
            return {
              kind: "candidate",
              candidate,
              accepted: true,
              lease: {
                session_id: request.session_identity!.session_id,
                close: async () => undefined,
              },
            };
          }),
        close: async () => undefined,
      },
    });
    const service = env.createCompletion(acquisition, 4);

    const pending = service.run(
      {
        selector: { kind: "literatures", literature_ids: env.ids },
        goal: "ASSET_READY",
      },
      {
        on_acquisition_attempt: async (
          _target,
          litId,
          attempt: AcquisitionAttempt,
        ) => {
          if (attempt.stage === "browser" && attempt.result === "escalated")
            escalated.add(litId);
        },
        on_target_finish: async (target, outcome) => {
          if (target.kind !== "literature") return false;
          settledCounts.set(
            target.literature_id,
            (settledCounts.get(target.literature_id) ?? 0) + 1,
          );
          if (
            outcome.partition === "completed" &&
            !browserIds.has(target.literature_id)
          )
            fastCompleted.add(target.literature_id);
          return false;
        },
      },
    );

    try {
      await Promise.all(fastEntered.map((d) => d.promise));
      for (const idx of [2, 0, 3, 1]) {
        releaseFastMiss[idx]!.resolve();
        await Promise.resolve();
      }
      await vi.waitFor(() => {
        expect(fastCompleted.size).toBe(fastIds.length);
        expect(escalated.size).toBe(4);
      });

      expect([...fastCompleted].sort()).toEqual([...fastIds].sort());
      for (const litId of env.ids.slice(0, 4)) {
        expect(settledCounts.get(litId) ?? 0).toBe(0);
        expect(escalated.has(litId)).toBe(true);
      }
      await vi.waitFor(() => expect(queuedInBrowser).toHaveLength(4));
      expect(queuedInBrowser).toEqual(env.ids.slice(0, 4));

      slowBrowserGate.resolve();
      const report = await pending;
      expect(report.end.kind).toBe("finished");
      expect(report.completed.map((item) => item.literature_id)).toEqual(
        env.ids,
      );
      expect(report.failed).toEqual([]);
      expect(report.interrupted).toEqual([]);
      for (const litId of env.ids) expect(settledCounts.get(litId)).toBe(1);
    } finally {
      for (const d of releaseFastMiss) d.resolve();
      slowBrowserGate.resolve();
      await pending.catch(() => undefined);
      await acquisition.close();
      await env.close();
    }
  });

  it("settles queued Browser items as interrupted when cancelled during Browser queueing", async () => {
    const env = await createBatchFixture(4);
    const controller = new AbortController();
    const queuedIds: string[] = [];
    let fourthEscalatedDone = false;
    const openedIds: string[] = [];
    const settled = new Map<string, string>();
    const settledCounts = new Map<string, number>();

    const scheduler = new BrowserArticleScheduler({
      sessions: 1,
      workers: 1,
      platform_cooldown_ms: 0,
      onQueued: (identity) => {
        queuedIds.push(identity.literature_id);
      },
    });
    const acquisition = env.createAcquisition({
      scheduler,
      fastSource: {
        source_name: "fixture-fast",
        acquisition_tier: "authorized-api",
        acquisition_stage: "publisher-api",
        ready: true,
        async discover(request, signal) {
          const doi = request.identifiers.find(
            (item) => item.namespace === "doi",
          )?.value;
          if (Number(doi?.split(".").at(-1)) === 2) {
            await new Promise<void>((_resolve, reject) => {
              const fail = () =>
                reject(new DOMException("aborted", "AbortError"));
              if (signal?.aborted) fail();
              else signal?.addEventListener("abort", fail, { once: true });
            });
          }
          return [];
        },
      },
      host: {
        deliverCandidate: async () => {
          throw new Error("expected openArticle scheduler path");
        },
        openArticle: async (request) => {
          openedIds.push(request.literature_id);
          return abortableExecution(request);
        },
        close: async () => undefined,
      },
    });
    const service = env.createCompletion(acquisition, 4);

    const pending = service.run(
      {
        selector: { kind: "literatures", literature_ids: env.ids },
        goal: "ASSET_READY",
      },
      {
        signal: controller.signal,
        on_acquisition_attempt: async (_target, litId, attempt) => {
          if (
            litId === env.ids[3] &&
            attempt.stage === "browser" &&
            attempt.result === "escalated"
          )
            fourthEscalatedDone = true;
        },
        on_target_finish: async (target, outcome) => {
          if (target.kind !== "literature") return false;
          settled.set(target.literature_id, outcome.partition);
          settledCounts.set(
            target.literature_id,
            (settledCounts.get(target.literature_id) ?? 0) + 1,
          );
          return false;
        },
      },
    );

    try {
      await vi.waitFor(() => {
        expect(openedIds).toContain(env.ids[0]);
        expect(queuedIds).toContain(env.ids[1]);
        expect(fourthEscalatedDone).toBe(true);
      });
      expect(queuedIds).not.toContain(env.ids[3]);
      controller.abort();
      const report = await pending;
      expect(openedIds).toEqual([env.ids[0]]);
      expect(report.end.kind).toBe("interrupted");
      expect(report.interrupted.map((item) => item.literature_id)).toEqual(
        env.ids,
      );
      for (const litId of env.ids) {
        expect(settled.get(litId)).toBe("interrupted");
        expect(settledCounts.get(litId)).toBe(1);
      }
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
      await acquisition.close();
      await env.close();
    }
  });

  it("starts BrowserArticleScheduler lifetime_ms only after the page actually opens, excluding queue and open wait", async () => {
    vi.useFakeTimers();
    const scheduler = new BrowserArticleScheduler({
      sessions: 1,
      workers: 1,
      platform_cooldown_ms: 0,
      lifetime_ms: 1_000,
    });
    const openGate1 = deferred();
    const openGate2 = deferred();
    const openStarted2 = deferred();
    const signal = new AbortController().signal;

    let result1: unknown;
    let result2: unknown;
    const p1 = scheduler
      .deliver(browserRequest(1, signal), async (request) => {
        await openGate1.promise;
        return abortableExecution(request);
      })
      .then((res) => {
        result1 = res;
        return res;
      });
    const p2 = scheduler
      .deliver(browserRequest(2, signal), async (request) => {
        openStarted2.resolve();
        await openGate2.promise;
        return abortableExecution(request);
      })
      .then((res) => {
        result2 = res;
        return res;
      });

    try {
      await vi.advanceTimersByTimeAsync(2_500);
      expect(result1).toBeUndefined();
      expect(result2).toBeUndefined();

      openGate1.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(999);
      expect(result1).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(await p1).toMatchObject({
        kind: "refused",
        code: "browser-session-lifetime",
      });

      await openStarted2.promise;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(result2).toBeUndefined();

      openGate2.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(999);
      expect(result2).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(await p2).toMatchObject({
        kind: "refused",
        code: "browser-session-lifetime",
      });
    } finally {
      openGate1.resolve();
      openGate2.resolve();
      await scheduler.close();
    }
  });

  it("keeps single-article EntryPdfAcquisitionService.acquire behavior unchanged", async () => {
    const env = await createBatchFixture(1);
    const litId = env.ids[0]!;
    const attempts: AcquisitionAttempt[] = [];
    const acquisition = env.createAcquisition({
      fastSource: {
        source_name: "fixture-fast",
        acquisition_tier: "authorized-api",
        acquisition_stage: "publisher-api",
        ready: true,
        discover: async () => [],
      },
      host: {
        deliverCandidate: async (request) => ({
          kind: "delivered",
          accepted: true,
          candidate: await env.downloadBrowserPdf(
            request.literature_id,
            "session-single",
            "browser-single",
            "https://browser.example/single.pdf",
          ),
        }),
        close: async () => undefined,
      },
    });

    try {
      const outcome = await acquisition.acquire({
        literature_id: litId,
        detail: await env.app.library.detail(litId),
        metadata_snapshot: (await env.app.database.currentFacts(litId))!
          .metadata_snapshot,
        signal: new AbortController().signal,
        on_attempt: async (attempt) => {
          attempts.push(attempt);
        },
      });
      expect(outcome).toMatchObject({ kind: "acquired", literature_id: litId });
      expect(
        attempts.some(
          (item) => item.stage === "browser" && item.result === "escalated",
        ),
      ).toBe(true);
    } finally {
      await acquisition.close();
      await env.close();
    }
  });
});
