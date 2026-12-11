import { describe, expect, it } from "vitest";
import { createServer, type AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";

import {
  NetworkHttpError,
  requestFollowingRedirects,
  requestOnce,
} from "../src/network/http.js";
import { resolveDestination } from "../src/network/policy.js";
import {
  NetworkBudgetCoordinator,
  NetworkBudgetError,
  type BudgetClock,
} from "../src/network/budget.js";

const limits = {
  maxConcurrency: 1,
  maxHostConcurrency: 1,
  maxResponseBytes: 4,
  maxRedirects: 1,
  maxRetries: 1,
  maxRetryAfterMs: 20,
} as const;

class ManualClock implements BudgetClock {
  private current = 0;
  private next = 0;
  private readonly timers = new Map<
    number,
    { at: number; callback: () => void }
  >();

  now(): number {
    return this.current;
  }

  setTimeout(
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout> {
    const id = this.next++;
    this.timers.set(id, { at: this.current + delayMs, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    this.timers.delete(handle as unknown as number);
  }

  fireEarly(): void {
    const timers = [...this.timers.values()];
    this.timers.clear();
    for (const timer of timers) timer.callback();
  }

  advance(delayMs: number): void {
    this.current += delayMs;
    for (const [id, timer] of [...this.timers]) {
      if (timer.at <= this.current) {
        this.timers.delete(id);
        timer.callback();
      }
    }
  }

  pendingTimers(): number {
    return this.timers.size;
  }
}

describe("network budget coordination", () => {
  it("keeps legacy shared connection-pool feedback local to its host", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    coordinator.applyRetryAfter("browser", "blocked.test", 1, {
      ...limits,
      maxRetryAfterMs: 1000,
    });
    const controller = new AbortController();
    const waiting = coordinator.acquire("browser", "blocked.test", limits, {
      signal: controller.signal,
    });
    const rejected = expect(waiting).rejects.toBeInstanceOf(NetworkBudgetError);
    const independent = await coordinator.acquire(
      "browser",
      "other.test",
      limits,
    );
    independent.release();
    controller.abort();
    await rejected;
    coordinator.close();
    expect(clock.pendingTimers()).toBe(0);
  });

  it("paces sequential callers across hosts in one quota group and leaves independent services runnable", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    const policy = { ...limits, minimumIntervalMs: 1000 };
    (await coordinator.acquire("shared-api", "a.test", policy)).release();
    let started = false;
    const next = coordinator
      .acquire("shared-api", "b.test", policy)
      .then((permit) => {
        started = true;
        return permit;
      });
    const independent = await coordinator.acquire(
      "separate-api",
      "a.test",
      policy,
    );
    independent.release();
    clock.advance(999);
    await Promise.resolve();
    expect(started).toBe(false);
    clock.advance(1);
    (await next).release();
    coordinator.close();
    expect(clock.pendingTimers()).toBe(0);
  });

  it("enforces simultaneous short and long rolling windows without counting cancelled waiters", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    const policy = {
      ...limits,
      windows: [
        { requests: 2, durationMs: 1000 },
        { requests: 3, durationMs: 5000 },
      ],
    };
    for (let i = 0; i < 2; i++)
      (await coordinator.acquire("api", "a.test", policy)).release();
    const cancelled = new AbortController();
    const abandoned = coordinator.acquire("api", "a.test", policy, {
      signal: cancelled.signal,
    });
    cancelled.abort();
    await expect(abandoned).rejects.toBeInstanceOf(NetworkBudgetError);
    let started = false;
    const third = coordinator
      .acquire("api", "a.test", policy)
      .then((permit) => {
        started = true;
        return permit;
      });
    clock.advance(999);
    await Promise.resolve();
    expect(started).toBe(false);
    clock.advance(1);
    (await third).release();
    started = false;
    const fourth = coordinator
      .acquire("api", "a.test", policy)
      .then((permit) => {
        started = true;
        return permit;
      });
    clock.advance(3999);
    await Promise.resolve();
    expect(started).toBe(false);
    clock.advance(1);
    (await fourth).release();
    coordinator.close();
  });

  it("shares Retry-After across hosts of a service and rechecks early timer wakeups", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    coordinator.applyRetryAfter("api", "a.test", 1, {
      ...limits,
      maxRetryAfterMs: 1000,
      retryAfterScope: "group",
    });
    let granted = false;
    const pending = coordinator
      .acquire("api", "cdn.test", limits)
      .then((permit) => {
        granted = true;
        return permit;
      });
    clock.fireEarly();
    await Promise.resolve();
    expect(granted).toBe(false);
    clock.advance(1000);
    (await pending).release();
    coordinator.close();
    expect(clock.pendingTimers()).toBe(0);
  });

  it("closes interval/window waiters and their timers", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    const policy = { ...limits, minimumIntervalMs: 10_000 };
    (await coordinator.acquire("api", "a.test", policy)).release();
    const pending = coordinator.acquire("api", "a.test", policy);
    coordinator.close();
    await expect(pending).rejects.toBeInstanceOf(NetworkBudgetError);
    expect(clock.pendingTimers()).toBe(0);
  });

  it.each([
    { minimumIntervalMs: -1 },
    { minimumIntervalMs: NaN },
    { windows: [{ requests: 0, durationMs: 1000 }] },
    { windows: [{ requests: 1, durationMs: 0 }] },
  ])("rejects malformed rate policies %j", (rate) => {
    expect(() =>
      new NetworkBudgetCoordinator().acquire("api", "a.test", {
        ...limits,
        ...rate,
      }),
    ).toThrow(NetworkBudgetError);
  });

  it("shares scope and host permits and releases them idempotently", async () => {
    const coordinator = new NetworkBudgetCoordinator();
    const first = await coordinator.acquire(
      "metadata",
      "api.example.test",
      limits,
    );
    let granted = false;
    const waiting = coordinator
      .acquire("metadata", "api.example.test", limits)
      .then((permit) => {
        granted = true;
        return permit;
      });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(granted).toBe(false);
    first.release();
    first.release();
    const second = await waiting;
    expect(granted).toBe(true);
    second.release();
  });

  it("cancels queued acquisition without leaking a waiter", async () => {
    const coordinator = new NetworkBudgetCoordinator();
    const first = await coordinator.acquire("scope", "host.test", limits);
    const controller = new AbortController();
    const waiting = coordinator.acquire("scope", "host.test", limits, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(NetworkBudgetError);
    first.release();
    const next = await coordinator.acquire("scope", "host.test", limits);
    next.release();
  });

  it("times out a queued acquisition and permits the next caller", async () => {
    const coordinator = new NetworkBudgetCoordinator();
    const first = await coordinator.acquire("scope", "host.test", limits);
    await expect(
      coordinator.acquire("scope", "host.test", limits, { timeoutMs: 5 }),
    ).rejects.toBeInstanceOf(NetworkBudgetError);
    first.release();
    const next = await coordinator.acquire("scope", "host.test", limits);
    next.release();
  });

  it("enforces response, redirect, and explicit retry budgets", async () => {
    const permit = await new NetworkBudgetCoordinator().acquire(
      "scope",
      "host.test",
      limits,
    );
    permit.consumeResponse(4);
    expect(() => permit.consumeResponse(1)).toThrow(NetworkBudgetError);
    permit.consumeRedirect();
    expect(() => permit.consumeRedirect()).toThrow(NetworkBudgetError);
    permit.consumeRetry();
    expect(() => permit.consumeRetry()).toThrow(NetworkBudgetError);
    permit.release();
  });

  it("releases the shared permit when a response exceeds the body budget", async () => {
    const server = createServer((socket) => {
      socket.on("data", () => {
        socket.end(
          "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd",
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const destination = await resolveDestination(
      `http://127.0.0.1:${port}/body`,
      () => [],
      {
        allowed_schemes: ["http"],
        allowed_classes: ["loopback"],
        allowed_addresses: ["127.0.0.1"],
        allowed_ports: [{ scheme: "http", port }],
      },
    );
    const coordinator = new NetworkBudgetCoordinator();
    try {
      const bodyLimits = { ...limits, maxResponseBytes: 2 } as const;
      await expect(
        requestOnce(destination, "127.0.0.1", {
          budget: { coordinator, scope: "body", limits: bodyLimits },
        }),
      ).rejects.toBeInstanceOf(NetworkHttpError);
      const next = await coordinator.acquire("body", "127.0.0.1", bodyLimits);
      next.release();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("shares the host permit across independent scopes", async () => {
    const coordinator = new NetworkBudgetCoordinator();
    const first = await coordinator.acquire("metadata", "shared.test", limits);
    let granted = false;
    const waiting = coordinator
      .acquire("references", "shared.test", limits)
      .then((permit) => {
        granted = true;
        return permit;
      });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(granted).toBe(false);
    first.release();
    const second = await waiting;
    second.release();
  });

  it("bounds Retry-After and keeps throttled acquisition queued", async () => {
    const coordinator = new NetworkBudgetCoordinator();
    coordinator.applyRetryAfter("scope", "host.test", 10, limits);
    let granted = false;
    const waiting = coordinator
      .acquire("scope", "host.test", limits)
      .then((permit) => {
        granted = true;
        return permit;
      });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(granted).toBe(false);
    await expect(waiting).resolves.toMatchObject({ host: "host.test" });
    const permit = await waiting;
    permit.release();
  });

  it("uses an injected clock for bounded Retry-After without wall-clock sleeping", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    coordinator.applyRetryAfter("scope", "clock.test", 5, limits);
    let granted = false;
    const waiting = coordinator
      .acquire("scope", "clock.test", limits)
      .then((permit) => {
        granted = true;
        return permit;
      });
    await Promise.resolve();
    expect(granted).toBe(false);
    clock.advance(20);
    const permit = await waiting;
    expect(granted).toBe(true);
    permit.release();
  });

  it("reschedules a Retry-After timer that fires before its deadline", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    coordinator.applyRetryAfter("scope", "early.test", 10, limits);
    const waiting = coordinator.acquire("scope", "early.test", limits);
    clock.advance(19);
    clock.fireEarly();
    clock.advance(1);
    const permit = await waiting;
    expect(permit.host).toBe("early.test");
    permit.release();
  });

  it("cancels queued work and Retry-After timers when the coordinator closes", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    coordinator.applyRetryAfter("scope", "closed.test", 10, limits);
    const waiting = coordinator.acquire("scope", "closed.test", limits);
    expect(clock.pendingTimers()).toBe(1);
    coordinator.close();
    await expect(waiting).rejects.toBeInstanceOf(NetworkBudgetError);
    await expect(
      coordinator.acquire("scope", "closed.test", limits),
    ).rejects.toBeInstanceOf(NetworkBudgetError);
    expect(clock.pendingTimers()).toBe(0);
  });

  it("rejects invalid budget and input values with a stable error", async () => {
    expect(() =>
      new NetworkBudgetCoordinator().applyRetryAfter(
        "",
        "host.test",
        1,
        limits,
      ),
    ).toThrow(NetworkBudgetError);
    expect(() =>
      new NetworkBudgetCoordinator().acquire("scope", "host.test", {
        ...limits,
        maxResponseBytes: 0,
      }),
    ).toThrow(NetworkBudgetError);
  });

  it("consumes retry and redirect budgets in one explicit request loop", async () => {
    let requests = 0;
    const server = createServer((socket) => {
      requests += 1;
      socket.on("data", () => {
        if (requests === 1) {
          socket.end(
            "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
          );
        } else {
          socket.end(
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
          );
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const coordinator = new NetworkBudgetCoordinator();
    const retryLimits = { ...limits, maxRetries: 1, maxRedirects: 0 } as const;
    try {
      await expect(
        requestFollowingRedirects(
          `http://retry.example:${port}/retry`,
          () => ["127.0.0.1"],
          {
            allowed_schemes: ["http"],
            allowed_classes: ["loopback"],
            allowed_addresses: ["127.0.0.1"],
            allowed_ports: [{ scheme: "http", port }],
          },
          {
            budget: {
              coordinator,
              scope: "retry-loop",
              limits: retryLimits,
            },
            maxRetries: 1,
          },
        ),
      ).resolves.toMatchObject({ status: 200 });
      expect(requests).toBe(2);
      const available = await coordinator.acquire(
        "retry-loop",
        "retry.example",
        retryLimits,
      );
      available.release();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects a redirect before opening the next hop when its budget is zero", async () => {
    let requests = 0;
    const server = createHttpServer((_request, response) => {
      requests += 1;
      response.writeHead(302, { Location: "/next", "Content-Length": 0 });
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(
        requestFollowingRedirects(
          `http://redirect.example:${port}/start`,
          () => ["127.0.0.1"],
          {
            allowed_schemes: ["http"],
            allowed_classes: ["loopback"],
            allowed_addresses: ["127.0.0.1"],
            allowed_ports: [{ scheme: "http", port }],
          },
          {
            budget: {
              coordinator: new NetworkBudgetCoordinator(),
              scope: "redirect-loop",
              limits: { ...limits, maxRedirects: 0 },
            },
          },
        ),
      ).rejects.toMatchObject({
        code: "network-http",
        reason: "redirect-limit",
      });
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails fast with budget-backoff when scope or host backoff exceeds timeoutMs", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    const groupPolicy = {
      ...limits,
      maxRetryAfterMs: 120_000,
      retryAfterScope: "group" as const,
    };
    coordinator.applyRetryAfter("provider-a", "a.test", 60, groupPolicy);

    await expect(
      coordinator.acquire("provider-a", "other-host.test", groupPolicy, {
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({
      name: "NetworkBudgetError",
      code: "network-budget",
      reason: "budget-backoff",
      retry_after_ms: 60_000,
    });
    expect(clock.pendingTimers()).toBe(0);

    // Independent scope is unaffected.
    const independent = await coordinator.acquire(
      "provider-b",
      "b.test",
      groupPolicy,
      { timeoutMs: 1_000 },
    );
    independent.release();

    // Host-scoped backoff rejects only the blocked host past its deadline.
    const hostPolicy = {
      ...limits,
      maxRetryAfterMs: 120_000,
      retryAfterScope: "host" as const,
    };
    coordinator.applyRetryAfter("shared", "blocked.test", 45, hostPolicy);
    await expect(
      coordinator.acquire("shared", "blocked.test", hostPolicy, {
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({
      code: "network-budget",
      reason: "budget-backoff",
      retry_after_ms: 45_000,
    });
    const siblingHost = await coordinator.acquire(
      "shared",
      "healthy.test",
      hostPolicy,
      { timeoutMs: 1_000 },
    );
    siblingHost.release();
    coordinator.close();
    expect(clock.pendingTimers()).toBe(0);
  });

  it("queues and succeeds when backoff unblocks within timeoutMs", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    const policy = {
      ...limits,
      maxRetryAfterMs: 120_000,
      retryAfterScope: "group" as const,
    };
    coordinator.applyRetryAfter("provider-a", "a.test", 10, policy);

    let granted = false;
    const waiting = coordinator
      .acquire("provider-a", "a.test", policy, { timeoutMs: 30_000 })
      .then((permit) => {
        granted = true;
        return permit;
      });
    clock.advance(9_999);
    await Promise.resolve();
    expect(granted).toBe(false);
    clock.advance(1);
    const permit = await waiting;
    expect(granted).toBe(true);
    permit.release();
    coordinator.close();
    expect(clock.pendingTimers()).toBe(0);
  });

  it("immediately rejects already-queued waiters when applyRetryAfter pushes unblock past their deadline", async () => {
    const clock = new ManualClock();
    const coordinator = new NetworkBudgetCoordinator(clock);
    const policy = {
      ...limits,
      maxRetryAfterMs: 120_000,
      retryAfterScope: "group" as const,
    };
    const first = await coordinator.acquire("provider-a", "a.test", policy, {
      timeoutMs: 30_000,
    });
    const shortWaiter = coordinator.acquire("provider-a", "a.test", policy, {
      timeoutMs: 30_000,
    });
    const longWaiter = coordinator.acquire("provider-a", "a.test", policy, {
      timeoutMs: 90_000,
    });

    clock.advance(500);
    coordinator.applyRetryAfter("provider-a", "a.test", 60, policy);

    await expect(shortWaiter).rejects.toMatchObject({
      code: "network-budget",
      reason: "budget-backoff",
      retry_after_ms: 60_000,
    });

    first.release();
    clock.advance(60_000);
    const permit = await longWaiter;
    permit.release();
    coordinator.close();
    expect(clock.pendingTimers()).toBe(0);
  });

  it("maps 429 and 5xx backoff exceeding timeoutMs to NetworkHttpError(budget-backoff) immediately", async () => {
    let status = 429;
    let requests = 0;
    const server = createHttpServer((_request, response) => {
      requests += 1;
      response.writeHead(status, { "Content-Length": 0 });
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const policy = {
      allowed_schemes: ["http"] as const,
      allowed_classes: ["loopback"] as const,
      allowed_addresses: ["127.0.0.1"] as const,
      allowed_ports: [{ scheme: "http" as const, port }],
    };
    const coordinator = new NetworkBudgetCoordinator();
    try {
      const rateLimits = {
        ...limits,
        maxRetries: 0,
        maxRedirects: 0,
        maxRetryAfterMs: 120_000,
        retryAfterScope: "group" as const,
        rateLimitBackoffMs: 60_000,
        serverErrorBackoffMs: 45_000,
      };
      const first = await requestFollowingRedirects(
        `http://provider429.example:${port}/paper/1`,
        () => ["127.0.0.1"],
        policy,
        {
          timeoutMs: 10_000,
          budget: { coordinator, scope: "rate-429", limits: rateLimits },
        },
      );
      expect(first.status).toBe(429);

      const started429 = Date.now();
      await expect(
        requestFollowingRedirects(
          `http://provider429.example:${port}/paper/2`,
          () => ["127.0.0.1"],
          policy,
          {
            timeoutMs: 10_000,
            budget: { coordinator, scope: "rate-429", limits: rateLimits },
          },
        ),
      ).rejects.toMatchObject({
        code: "network-http",
        reason: "budget-backoff",
        retry_after_ms: expect.any(Number),
      });
      expect(Date.now() - started429).toBeLessThan(1_000);
      expect(requests).toBe(1);

      // 5xx backoff exceeding timeoutMs also fails fast.
      status = 503;
      const first5xx = await requestFollowingRedirects(
        `http://provider5xx.example:${port}/paper/1`,
        () => ["127.0.0.1"],
        policy,
        {
          timeoutMs: 10_000,
          budget: { coordinator, scope: "rate-5xx", limits: rateLimits },
        },
      );
      expect(first5xx.status).toBe(503);
      const started5xx = Date.now();
      await expect(
        requestFollowingRedirects(
          `http://provider5xx.example:${port}/paper/2`,
          () => ["127.0.0.1"],
          policy,
          {
            timeoutMs: 10_000,
            budget: { coordinator, scope: "rate-5xx", limits: rateLimits },
          },
        ),
      ).rejects.toMatchObject({
        code: "network-http",
        reason: "budget-backoff",
        retry_after_ms: expect.any(Number),
      });
      expect(Date.now() - started5xx).toBeLessThan(1_000);
      expect(requests).toBe(2);
    } finally {
      coordinator.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
