import { sha256 } from "@sciretriever/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PortalResourceGateError,
  type PortalResourceGate,
  type PortalResourcePool,
} from "../src/application/portal-gate.js";
import { ArchiveOrchestrator } from "../src/archive/orchestrator.js";
import { createApplication } from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import type { BrowserDeliveryRequest } from "../src/browser/boundary.js";
import {
  IpcPortalResourceClient,
  PortalNetworkBudgetCoordinator,
  type PortalResourceClientEvent,
} from "../src/cli/portal-resource-ipc.js";
import {
  bundlePreview,
  parseCredentialText,
} from "../src/configuration/credentials.js";
import {
  AccountConfigurationError,
  validateAccountLayerObject,
} from "../src/configuration/account-layer.js";
import {
  ConfigurationBoundaryError,
  DEFAULT_ACCOUNTS_BROWSER_SESSIONS,
  DEFAULT_ACCOUNTS_MODEL_CONCURRENCY,
  DEFAULT_ACCOUNTS_PARSING_CONCURRENCY,
  parseConfiguration,
  parseToml,
} from "../src/configuration/index.js";
import { renderConfigurationText } from "../src/configuration/owner.js";
import { withActivity } from "../src/logging/activity.js";
import {
  NetworkBudgetCoordinator,
  NetworkBudgetError,
  type BudgetClock,
  type BudgetLimits,
} from "../src/network/budget.js";
import { PortalResourceCoordinator } from "../src/workbench/portal-resources.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

class FakeBudgetClock implements BudgetClock {
  private time = 0;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { at: number; callback: () => void }
  >();

  now(): number {
    return this.time;
  }

  setTimeout(
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + delayMs, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    this.timers.delete(handle as unknown as number);
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let nextId: number | undefined;
      let nextAt = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextId = id;
        }
      }
      if (nextId === undefined) break;
      const entry = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.time = entry.at;
      entry.callback();
    }
    this.time = target;
  }
}

/** Wire an in-memory IpcPortalResourceClient directly to a PortalResourceCoordinator. */
function connectWorkerClient(
  coordinator: PortalResourceCoordinator,
  ownerKey: string,
  accountId: string,
): {
  readonly client: IpcPortalResourceClient;
  readonly sent: PortalResourceClientEvent[];
  disconnect(): void;
} {
  const sent: PortalResourceClientEvent[] = [];
  let connected = true;
  const client = new IpcPortalResourceClient((event) => {
    sent.push(event);
    if (!connected) return;
    if (event.event === "resource-acquire") {
      void coordinator
        .acquire({
          ownerKey,
          accountId,
          pool: event.pool,
          requestId: event.request_id,
        })
        .then(
          (leaseId) => {
            if (!connected) {
              coordinator.release(ownerKey, leaseId);
              return;
            }
            client.handleCommand({
              command: "resource-granted",
              request_id: event.request_id,
              lease_id: leaseId,
            });
          },
          (reason: unknown) => {
            if (!connected) return;
            client.handleCommand({
              command: "resource-denied",
              request_id: event.request_id,
              reason: typeof reason === "string" ? reason : "unavailable",
            });
          },
        );
    } else if (event.event === "resource-release") {
      coordinator.release(ownerKey, event.lease_id);
    } else if (event.event === "resource-cancel") {
      coordinator.cancel(ownerKey, event.request_id);
    } else if (event.event === "network-acquire") {
      void coordinator
        .acquireNetwork({
          ownerKey,
          accountId,
          requestId: event.request_id,
          scope: event.scope,
          host: event.host,
          limits: event.limits,
          ...(event.timeout_ms === undefined
            ? {}
            : { timeoutMs: event.timeout_ms }),
        })
        .then(
          (leaseId) => {
            if (!connected) {
              coordinator.releaseNetwork(ownerKey, leaseId);
              return;
            }
            client.handleCommand({
              command: "network-granted",
              request_id: event.request_id,
              lease_id: leaseId,
            });
          },
          (reason: unknown) => {
            if (!connected) return;
            client.handleCommand({
              command: "network-denied",
              request_id: event.request_id,
              reason: typeof reason === "string" ? reason : "network-budget",
            });
          },
        );
    } else if (event.event === "network-release") {
      coordinator.releaseNetwork(ownerKey, event.lease_id);
    } else if (event.event === "network-cancel") {
      coordinator.cancelNetwork(ownerKey, event.request_id);
    } else if (event.event === "network-retry-after") {
      coordinator.applyNetworkRetryAfter({
        scope: event.scope,
        host: event.host,
        seconds: event.seconds,
        limits: event.limits,
      });
    }
  });
  return {
    client,
    sent,
    disconnect() {
      connected = false;
      coordinator.releaseOwner(ownerKey);
      client.close();
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe("[accounts] concurrency and model_weights settings (spec §11.1)", () => {
  it("applies documented defaults, parses valid custom values, and round-trips", () => {
    const defaults = parseConfiguration("");
    expect(defaults.accounts).toEqual({
      data_root: null,
      default_agents_quota: null,
      default_parsing_quota: null,
      model_concurrency: DEFAULT_ACCOUNTS_MODEL_CONCURRENCY,
      parsing_concurrency: DEFAULT_ACCOUNTS_PARSING_CONCURRENCY,
      browser_sessions: DEFAULT_ACCOUNTS_BROWSER_SESSIONS,
      model_weights: {},
    });
    expect(defaults.accounts.model_concurrency).toBe(16);
    expect(defaults.accounts.parsing_concurrency).toBe(2);
    expect(defaults.accounts.browser_sessions).toBe(2);
    expect(renderConfigurationText(defaults)).not.toContain("[accounts]");

    const custom = parseConfiguration(
      [
        "[accounts]",
        'data_root = "/var/lib/sciretriever-accounts"',
        "model_concurrency = 12",
        "parsing_concurrency = 4",
        "browser_sessions = 3",
        "",
        "[accounts.model_weights]",
        '"openai/gpt-4o" = 1.5',
        '"anthropic/claude-sonnet" = 2',
        "",
      ].join("\n"),
    );
    expect(custom.accounts).toEqual({
      data_root: "/var/lib/sciretriever-accounts",
      default_agents_quota: null,
      default_parsing_quota: null,
      model_concurrency: 12,
      parsing_concurrency: 4,
      browser_sessions: 3,
      model_weights: {
        "openai/gpt-4o": 1.5,
        "anthropic/claude-sonnet": 2,
      },
    });
    const rendered = renderConfigurationText(custom);
    expect(rendered).toContain('["accounts"]');
    expect(rendered).toContain('["accounts"."model_weights"]');
    expect(parseConfiguration(rendered).accounts).toEqual(custom.accounts);
  });

  it("rejects invalid concurrency/weight values and rejects [accounts] in account-layer config", () => {
    const invalidConfigs = [
      "[accounts]\nmodel_concurrency = 0\n",
      "[accounts]\nmodel_concurrency = -2\n",
      "[accounts]\nmodel_concurrency = 2.5\n",
      "[accounts]\nparsing_concurrency = 0\n",
      "[accounts]\nbrowser_sessions = 0\n",
      '[accounts.model_weights]\n"openai/gpt-4o" = 0\n',
      '[accounts.model_weights]\n"openai/gpt-4o" = -1.5\n',
      '[accounts.model_weights]\n"not-a-model-ref" = 1.0\n',
    ];
    for (const text of invalidConfigs) {
      expect(() => parseConfiguration(text)).toThrow(
        ConfigurationBoundaryError,
      );
    }

    expect(() =>
      validateAccountLayerObject(
        parseToml("[accounts]\nmodel_concurrency = 16\n"),
      ),
    ).toThrow(AccountConfigurationError);
    expect(() =>
      validateAccountLayerObject(
        parseToml('[accounts.model_weights]\n"openai/gpt-4o" = 1\n'),
      ),
    ).toThrow(AccountConfigurationError);
  });
});

describe("PortalResourceCoordinator fairness, cancellation, and crash reclamation", () => {
  it("serves two accounts round-robin (FIFO within account) when each submits 10 requests with pool size 2", async () => {
    const coordinator = new PortalResourceCoordinator({
      limits: { model: 2, parsing: 2, browser: 2 },
    });
    try {
      // Fill the 2 initial slots with a temporary holder so both accounts queue all 10 requests cleanly.
      const hold1 = await coordinator.acquire({
        ownerKey: "setup:1",
        accountId: "setup",
        pool: "model",
        requestId: "hold-1",
      });
      const hold2 = await coordinator.acquire({
        ownerKey: "setup:1",
        accountId: "setup",
        pool: "model",
        requestId: "hold-2",
      });

      const grantedOrder: string[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      const pending: Promise<void>[] = [];

      const enqueueAccount = (account: "A" | "B") => {
        for (let i = 0; i < 10; i++) {
          const reqId = `${account}-${i}`;
          const p = coordinator
            .acquire({
              ownerKey: `${account}:1`,
              accountId: account,
              pool: "model",
              requestId: reqId,
            })
            .then(async (leaseId) => {
              inFlight++;
              maxInFlight = Math.max(maxInFlight, inFlight);
              grantedOrder.push(reqId);
              await Promise.resolve();
              inFlight--;
              coordinator.release(`${account}:1`, leaseId);
            });
          pending.push(p);
        }
      };

      // Account A submits all 10 requests BEFORE Account B submits any.
      enqueueAccount("A");
      enqueueAccount("B");

      // Free the 2 initial holders to unleash round-robin draining.
      coordinator.release("setup:1", hold1);
      coordinator.release("setup:1", hold2);

      await Promise.all(pending);

      expect(maxInFlight).toBe(2);
      expect(grantedOrder).toHaveLength(20);
      // Every pair of grants alternates A then B, and within each account stays strictly FIFO 0..9.
      const expected: string[] = [];
      for (let i = 0; i < 10; i++) {
        expected.push(`A-${i}`, `B-${i}`);
      }
      expect(grantedOrder).toEqual(expected);
      expect(coordinator.snapshot().pools.model).toEqual({
        limit: 2,
        active: 0,
        waiting: 0,
      });
    } finally {
      coordinator.close();
    }
  });

  it("cancels pending waiters cleanly and releases late in-flight grants without leaking slots", async () => {
    const coordinator = new PortalResourceCoordinator({
      limits: { model: 1, parsing: 1, browser: 1 },
    });
    try {
      const lease1 = await coordinator.acquire({
        ownerKey: "alice:1",
        accountId: "alice",
        pool: "parsing",
        requestId: "r1",
      });
      const waitCancel = coordinator.acquire({
        ownerKey: "bob:1",
        accountId: "bob",
        pool: "parsing",
        requestId: "r2-cancel",
      });
      const waitKeep = coordinator.acquire({
        ownerKey: "carol:1",
        accountId: "carol",
        pool: "parsing",
        requestId: "r3-keep",
      });

      expect(coordinator.cancel("bob:1", "r2-cancel")).toBe(true);
      await expect(waitCancel).rejects.toBe("cancelled");

      coordinator.release("alice:1", lease1);
      const lease3 = await waitKeep;
      expect(lease3).toMatch(/^parsing-/u);
      coordinator.release("carol:1", lease3);
      expect(coordinator.snapshot().pools.parsing).toEqual({
        limit: 1,
        active: 0,
        waiting: 0,
      });

      // Verify worker-side AbortSignal cancellation + in-flight grant race cleanup.
      const sent: PortalResourceClientEvent[] = [];
      const client = new IpcPortalResourceClient((event) => sent.push(event));
      const ac = new AbortController();
      const pendingAcquire = client.acquire("model", ac.signal);
      const reqEvent = sent.find((e) => e.event === "resource-acquire");
      expect(reqEvent?.event).toBe("resource-acquire");
      ac.abort();
      await expect(pendingAcquire).rejects.toMatchObject({
        code: "portal-resource-cancelled",
      });
      expect(sent.some((e) => e.event === "resource-cancel")).toBe(true);

      // Simulate a grant that was already in flight before cancel reached portal.
      client.handleCommand({
        command: "resource-granted",
        request_id:
          reqEvent?.event === "resource-acquire" ? reqEvent.request_id : "",
        lease_id: "late-lease-123",
      });
      expect(sent).toContainEqual({
        event: "resource-release",
        lease_id: "late-lease-123",
      });
      client.close();
    } finally {
      coordinator.close();
    }
  });

  it("reclaims all held leases and pending waits immediately when a worker exits", async () => {
    const coordinator = new PortalResourceCoordinator({
      limits: { model: 2, parsing: 1, browser: 1 },
    });
    try {
      const workerA = connectWorkerClient(coordinator, "alice:1", "alice");
      const workerB = connectWorkerClient(coordinator, "bob:1", "bob");

      // Worker A grabs both model slots and queues one more waiter.
      const a1 = await workerA.client.acquire("model");
      const a2 = await workerA.client.acquire("model");
      expect(a1.lease_id).toBeTruthy();
      expect(a2.lease_id).toBeTruthy();
      const a3 = workerA.client.acquire("model");

      // Worker B waits for 2 model slots.
      const b1 = workerB.client.acquire("model");
      const b2 = workerB.client.acquire("model");
      await flushMicrotasks();
      expect(coordinator.snapshot().pools.model).toEqual({
        limit: 2,
        active: 2,
        waiting: 3,
      });

      // Worker A crashes/exits without releasing a1 or a2!
      workerA.disconnect();

      await expect(a3).rejects.toBeInstanceOf(PortalResourceGateError);
      const [leaseB1, leaseB2] = await Promise.all([b1, b2]);
      expect(leaseB1.pool).toBe("model");
      expect(leaseB2.pool).toBe("model");
      expect(coordinator.snapshot().pools.model).toEqual({
        limit: 2,
        active: 2,
        waiting: 0,
      });

      leaseB1.release();
      leaseB2.release();
      await flushMicrotasks();
      expect(coordinator.snapshot().pools.model).toEqual({
        limit: 2,
        active: 0,
        waiting: 0,
      });
      workerB.disconnect();
    } finally {
      coordinator.close();
    }
  });

  it("enforces shared AccessScope rate policy, retry-after, round-robin, and crash reclaim across two IPC workers", async () => {
    const clock = new FakeBudgetClock();
    const coordinator = new PortalResourceCoordinator({ networkClock: clock });
    try {
      const workerA = connectWorkerClient(coordinator, "alice:1", "alice");
      const workerB = connectWorkerClient(coordinator, "bob:1", "bob");

      // Subclass check required by loopback/probe boundaries.
      expect(workerA.client.networkBudget).toBeInstanceOf(
        NetworkBudgetCoordinator,
      );
      expect(workerA.client.networkBudget).toBeInstanceOf(
        PortalNetworkBudgetCoordinator,
      );

      const limits: BudgetLimits = {
        maxConcurrency: 1,
        maxHostConcurrency: 1,
        minimumIntervalMs: 1_000,
        windows: [{ requests: 2, durationMs: 5_000 }],
        retryAfterScope: "group",
        maxResponseBytes: 1_048_576,
        maxRedirects: 2,
        maxRetries: 1,
      };

      // 1. Worker A acquires at t=0; Worker B must wait for release AND minimumIntervalMs (1000ms).
      const permitA1 = await workerA.client.networkBudget.acquire(
        "openalex",
        "api.openalex.org",
        limits,
      );
      let b1GrantedAt: number | null = null;
      const b1Promise = workerB.client.networkBudget
        .acquire("openalex", "api.openalex.org", limits)
        .then((permit) => {
          b1GrantedAt = clock.now();
          return permit;
        });

      clock.advance(200);
      permitA1.release();
      await flushMicrotasks();
      expect(b1GrantedAt).toBeNull();

      clock.advance(799);
      await flushMicrotasks();
      expect(b1GrantedAt).toBeNull();

      clock.advance(1);
      const permitB1 = await b1Promise;
      expect(b1GrantedAt).toBe(1_000);

      // 2. Retry-After applied by Worker B blocks Worker A across libraries on the shared scope.
      workerB.client.networkBudget.applyRetryAfter(
        "openalex",
        "api.openalex.org",
        6,
        limits,
      );
      permitB1.release();
      await flushMicrotasks();

      let a2GrantedAt: number | null = null;
      const a2Promise = workerA.client.networkBudget
        .acquire("openalex", "api.openalex.org", limits)
        .then((permit) => {
          a2GrantedAt = clock.now();
          return permit;
        });
      clock.advance(5_999);
      await flushMicrotasks();
      expect(a2GrantedAt).toBeNull();

      clock.advance(1);
      const permitA2 = await a2Promise;
      expect(permitA2.scope).toBe("openalex");
      expect(a2GrantedAt).toBe(7_000);

      // 3. Worker A crashes while holding permitA2 -> Worker B is unblocked after interval!
      const b2Promise = workerB.client.networkBudget.acquire(
        "openalex",
        "api.openalex.org",
        limits,
      );
      workerA.disconnect();
      clock.advance(1_000);
      const permitB2 = await b2Promise;
      permitB2.release();

      // 4. Local abort cancels pending network wait with NetworkBudgetError.
      const holder = await workerB.client.networkBudget.acquire(
        "crossref",
        "api.crossref.org",
        {
          maxConcurrency: 1,
          maxResponseBytes: 1024,
          maxRedirects: 0,
          maxRetries: 0,
        },
      );
      const ac = new AbortController();
      const aborted = workerB.client.networkBudget.acquire(
        "crossref",
        "api.crossref.org",
        {
          maxConcurrency: 1,
          maxResponseBytes: 1024,
          maxRedirects: 0,
          maxRetries: 0,
        },
        { signal: ac.signal },
      );
      ac.abort();
      await expect(aborted).rejects.toBeInstanceOf(NetworkBudgetError);
      holder.release();
      workerB.disconnect();
    } finally {
      coordinator.close();
    }
  });
});

describe("Worker acquire points for lane1, lane2, and browser pools", () => {
  it("acquires and releases lane1 and lane2 leases around build-archive execution in portal mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-lane-gate-"));
    tempDirs.push(dir);
    const events: string[] = [];
    const gate: PortalResourceGate = {
      acquire: async (pool: PortalResourcePool) => {
        events.push(`acquire:${pool}`);
        return {
          pool,
          lease_id: `lease-${pool}-${events.length}`,
          release: () => {
            events.push(`release:${pool}`);
          },
        };
      },
    };
    const app = await createApplication(dir, {
      portalGate: gate,
      indexRefreshIntervalMs: null,
    });
    const spyFinish = vi
      .spyOn(ArchiveOrchestrator.prototype, "finish")
      .mockResolvedValue(undefined);
    const spyLane1 = vi
      .spyOn(ArchiveOrchestrator.prototype, "buildLane1")
      .mockImplementation(async () => {
        events.push("run:lane1");
        return {
          kind: "lane2",
          vocabularyBefore: 0,
          runId: "run-1",
        };
      });
    const spyLane2 = vi
      .spyOn(ArchiveOrchestrator.prototype, "buildLane2")
      .mockImplementation(async () => {
        events.push("run:lane2");
        return {
          schema_version: 2,
          literature_id: litId,
          outcome: "ready",
          steps: [],
          issues: [],
          readiness: { ready: true, status: "ready" },
        } as never;
      });
    let litId = "";
    try {
      await withActivity({ actor: "mcp:lane-gate" }, () =>
        executeMaintenance(app, "import-bibliography", {
          format: "bibtex",
          content:
            "@article{lane1,title={Synthetic lane gate paper},year={2026},doi={10.5555/lane-gate-1}}\n",
          file_name: "lane.bib",
        }),
      );
      const found = await app.library.search({
        query: { text: "Synthetic lane gate paper" },
        limit: 5,
      });
      litId = found.items[0]!.literature.literature_id;

      const job = await app.processingTasks!.submit({
        schema_version: 1,
        idempotency_key: "lane-gate-test-1",
        operations: [
          {
            operation: "build-archive",
            request: {
              schema_version: 2,
              literature_id: litId,
            },
          },
        ],
      });
      await app.processingTasks!.run(job.job_id);
      expect(events).toEqual([
        "acquire:lane1",
        "run:lane1",
        "release:lane1",
        "acquire:lane2",
        "run:lane2",
        "release:lane2",
      ]);
    } finally {
      spyFinish.mockRestore();
      spyLane1.mockRestore();
      spyLane2.mockRestore();
      await app.close();
    }
  });

  it("acquires and releases browser pool lease across BrowserSessionHost open-to-close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-browser-gate-"));
    tempDirs.push(dir);
    const events: string[] = [];
    const gate: PortalResourceGate = {
      acquire: async (pool: PortalResourcePool) => {
        events.push(`acquire:${pool}`);
        return {
          pool,
          lease_id: `lease-${pool}-${events.length}`,
          release: () => {
            events.push(`release:${pool}`);
          },
        };
      },
    };

    const app = await createApplication(dir, {
      portalGate: gate,
      browserRuntimeAvailable: true,
      browserAdmitNavigation: async () => "https://example.org/paper",
      browserHost: () => ({
        deliverCandidate: async () => {
          events.push("deliver");
          return {
            kind: "refused",
            code: "browser-no-pdf",
            reason: "synthetic",
            retryable: false,
          };
        },
        close: async () => {
          events.push("host-close");
        },
      }),
      configurationSnapshot: {
        revision: "missing",
        configuration: parseConfiguration(
          '[browser]\nenabled = true\nprofile = "default"\n',
        ),
        services: { parsing: "system", agents: "system" },
      },
    });
    try {
      const host = app.browserHost();
      expect(host).not.toBeNull();
      const req: BrowserDeliveryRequest = {
        literature_id: "00000000-0000-0000-0000-000000000001",
        identifier: "doi:10.5555/synthetic",
        version: "published",
        start_url: "https://example.org/paper",
        metadata_snapshot: {
          revision: 1,
          sha256: await sha256(new TextEncoder().encode("synthetic-metadata")),
        },
        signal: new AbortController().signal,
      };
      await host!.deliverCandidate(req);
      expect(events).toEqual(["acquire:browser", "deliver", "release:browser"]);
    } finally {
      await app.close();
    }
  });

  it("excludes account-layer Agents from the portal model pool while capping system-layer Agents", async () => {
    const coordinator = new PortalResourceCoordinator({
      limits: { model: 2, parsing: 1, browser: 1 },
    });
    const aliceConn = connectWorkerClient(coordinator, "alice:1", "alice");
    const bobConn = connectWorkerClient(coordinator, "bob:1", "bob");
    const carolConn = connectWorkerClient(coordinator, "carol:1", "carol");

    const aliceDir = await mkdtemp(join(tmpdir(), "sciretriever-gate-alice-"));
    const bobDir = await mkdtemp(join(tmpdir(), "sciretriever-gate-bob-"));
    const carolDir = await mkdtemp(join(tmpdir(), "sciretriever-gate-carol-"));
    tempDirs.push(aliceDir, bobDir, carolDir);

    let sysInFlight = 0;
    let sysMaxInFlight = 0;
    let releaseSysWave!: () => void;
    const sysWaveBarrier = new Promise<void>((resolve) => {
      releaseSysWave = resolve;
    });
    let waveReleased = false;
    let waveReadyResolve!: () => void;
    let waveReadyReject!: (error: unknown) => void;
    const waveReady = new Promise<void>((resolve, reject) => {
      waveReadyResolve = resolve;
      waveReadyReject = reject;
    });

    const sysConfigText = [
      "[providers.sysllm]",
      'api = "openai-chat-completions"',
      'base_url = "https://sys-llm.example/v1"',
      "",
      '[models."sysllm/shared"]',
      "stream = false",
      "",
      "[analyze]",
      'model = "sysllm/shared"',
      "",
    ].join("\n");
    const sysConfig = parseConfiguration(sysConfigText);
    const sysCredsText = [
      "[providers.sysllm]",
      'api_key = "sys-test-key"',
      'origin = "https://sys-llm.example"',
      "",
    ].join("\n");
    const sysCreds = parseCredentialText(sysCredsText);
    expect(bundlePreview(sysCreds).sections).toHaveLength(1);

    const carolConfigText = [
      "[providers.carolllm]",
      'api = "openai-chat-completions"',
      'base_url = "https://carol-llm.example/v1"',
      "",
      '[models."carolllm/own"]',
      "stream = false",
      "",
      "[analyze]",
      'model = "carolllm/own"',
      "",
    ].join("\n");
    const carolConfig = parseConfiguration(carolConfigText);
    const carolCredsText = [
      "[providers.carolllm]",
      'api_key = "carol-test-key"',
      'origin = "https://carol-llm.example"',
      "",
    ].join("\n");
    const carolCreds = parseCredentialText(carolCredsText);

    for (const [homeDir, cfgText, credsText] of [
      [aliceDir, sysConfigText, sysCredsText],
      [bobDir, sysConfigText, sysCredsText],
      [carolDir, carolConfigText, carolCredsText],
    ] as const) {
      await mkdir(join(homeDir, ".sciretriever"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(join(homeDir, ".sciretriever", "config.toml"), cfgText, {
        mode: 0o600,
      });
      await writeFile(
        join(homeDir, ".sciretriever", "credentials.toml"),
        credsText,
        { mode: 0o600 },
      );
    }

    const makeOkResponse = (label: string, model: string) => ({
      status: 200,
      headers: [["content-type", "application/json"]] as const,
      body: new TextEncoder().encode(
        JSON.stringify({
          id: `chatcmpl-${label}`,
          object: "chat.completion",
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({ answer: label }),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }),
      ),
    });

    const sysTransportFactory = () => async () => {
      sysInFlight++;
      sysMaxInFlight = Math.max(sysMaxInFlight, sysInFlight);
      if (sysInFlight === 2) waveReadyResolve();
      try {
        if (!waveReleased) await sysWaveBarrier;
        return makeOkResponse("sys", "shared");
      } finally {
        sysInFlight--;
      }
    };

    let carolCalls = 0;
    const carolTransportFactory = () => async () => {
      carolCalls++;
      return makeOkResponse("carol", "own");
    };

    const aliceApp = await createApplication(aliceDir, {
      portalGate: aliceConn.client,
      networkBudget: aliceConn.client.networkBudget,
      configurationSnapshot: {
        revision: "missing",
        configuration: sysConfig,
        services: { parsing: "system", agents: "system" },
      },
      startupCredentials: sysCreds,
      agentTransportFactory: sysTransportFactory,
    });
    const bobApp = await createApplication(bobDir, {
      portalGate: bobConn.client,
      networkBudget: bobConn.client.networkBudget,
      configurationSnapshot: {
        revision: "missing",
        configuration: sysConfig,
        services: { parsing: "system", agents: "system" },
      },
      startupCredentials: sysCreds,
      agentTransportFactory: sysTransportFactory,
    });
    const carolApp = await createApplication(carolDir, {
      portalGate: carolConn.client,
      networkBudget: carolConn.client.networkBudget,
      configurationSnapshot: {
        revision: "missing",
        configuration: carolConfig,
        services: { parsing: "system", agents: "account" },
      },
      startupCredentials: carolCreds,
      systemConfiguration: sysConfig,
      systemCredentials: sysCreds,
      agentTransportFactory: carolTransportFactory,
    });

    const callAgent = (app: typeof aliceApp, id: string) =>
      app.agents.execute({
        role: "analysis",
        messages: [
          { role: "user", parts: [{ media_type: "text/plain", text: id }] },
        ],
        required_capabilities: ["structured_text"],
        response_schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
          additionalProperties: false,
        },
        input_sha256: "a".repeat(64),
      });

    try {
      // Alice & Bob launch 4 concurrent unified model calls against pool size 2.
      const unifiedRuns = [
        callAgent(aliceApp, "a1"),
        callAgent(aliceApp, "a2"),
        callAgent(bobApp, "b1"),
        callAgent(bobApp, "b2"),
      ];
      for (const p of unifiedRuns) p.catch((err) => waveReadyReject(err));
      await waveReady;
      // Wait for the remaining 2 unified requests to finish reading credentials and queue on the portal.
      for (let i = 0; i < 100; i++) {
        if (coordinator.snapshot().pools.model.waiting === 2) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(sysInFlight).toBe(2);
      expect(sysMaxInFlight).toBe(2);
      expect(coordinator.snapshot().pools.model).toEqual({
        limit: 2,
        active: 2,
        waiting: 2,
      });

      // While unified model pool is 100% saturated, Carol (account-layer Agents)
      // completes immediately without acquiring a `model` pool lease.
      const carolResult = await callAgent(carolApp, "c1");
      expect(carolResult.kind).toBe("structured");
      expect(carolCalls).toBe(1);
      expect(
        carolConn.sent.some(
          (e) => e.event === "resource-acquire" && e.pool === "model",
        ),
      ).toBe(false);

      // Release unified barrier -> remaining 2 unified calls finish under cap 2.
      waveReleased = true;
      releaseSysWave();
      const results = await Promise.all(unifiedRuns);
      expect(results).toHaveLength(4);
      expect(sysMaxInFlight).toBe(2);
      expect(coordinator.snapshot().pools.model).toEqual({
        limit: 2,
        active: 0,
        waiting: 0,
      });
    } finally {
      waveReleased = true;
      releaseSysWave();
      await aliceApp.close();
      await bobApp.close();
      await carolApp.close();
      aliceConn.disconnect();
      bobConn.disconnect();
      carolConn.disconnect();
      coordinator.close();
    }
  });

  it("propagates budget-backoff and retry_after_ms across portal network IPC without waiting for timeout", async () => {
    const coordinator = new PortalResourceCoordinator();
    const conn = connectWorkerClient(coordinator, "w-alice", "alice");
    const limits = {
      maxConcurrency: 1,
      maxHostConcurrency: 1,
      maxResponseBytes: 4096,
      maxRedirects: 0,
      maxRetries: 0,
      maxRetryAfterMs: 120_000,
      retryAfterScope: "group" as const,
    };
    try {
      conn.client.networkBudget.applyRetryAfter(
        "semantic-scholar/api/graph",
        "api.semanticscholar.org",
        60,
        limits,
      );
      const started = Date.now();
      await expect(
        conn.client.networkBudget.acquire(
          "semantic-scholar/api/graph",
          "api.semanticscholar.org",
          limits,
          { timeoutMs: 30_000 },
        ),
      ).rejects.toMatchObject({
        code: "network-budget",
        reason: "budget-backoff",
        retry_after_ms: expect.any(Number),
      });
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      conn.disconnect();
      coordinator.close();
    }
  });
});
