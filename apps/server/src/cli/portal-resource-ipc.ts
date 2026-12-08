import { randomUUID } from "node:crypto";
import {
  PortalResourceGateError,
  type PortalResourceGate,
  type PortalResourceLease,
  type PortalResourcePool,
} from "../application/portal-gate.js";
import {
  createBudgetUsage,
  NetworkBudgetCoordinator,
  NetworkBudgetError,
  validateBudgetTarget,
  type BudgetAcquireOptions,
  type BudgetLimits,
  type BudgetPermit,
} from "../network/budget.js";

export type PortalResourceClientEvent =
  | {
      readonly event: "resource-acquire";
      readonly pool: PortalResourcePool;
      readonly request_id: string;
    }
  | {
      readonly event: "resource-release";
      readonly lease_id: string;
    }
  | {
      readonly event: "resource-cancel";
      readonly request_id: string;
    }
  | {
      readonly event: "network-acquire";
      readonly request_id: string;
      readonly scope: string;
      readonly host: string;
      readonly limits: BudgetLimits;
      readonly timeout_ms?: number;
    }
  | {
      readonly event: "network-release";
      readonly lease_id: string;
    }
  | {
      readonly event: "network-cancel";
      readonly request_id: string;
    }
  | {
      readonly event: "network-retry-after";
      readonly scope: string;
      readonly host: string;
      readonly seconds: number;
      readonly limits: BudgetLimits;
    };

export type PortalResourceServerCommand =
  | {
      readonly command: "resource-granted";
      readonly request_id: string;
      readonly lease_id: string;
    }
  | {
      readonly command: "resource-denied";
      readonly request_id: string;
      readonly reason: string;
    }
  | {
      readonly command: "network-granted";
      readonly request_id: string;
      readonly lease_id: string;
    }
  | {
      readonly command: "network-denied";
      readonly request_id: string;
      readonly reason: string;
    };

interface PendingPoolRequest {
  readonly pool: PortalResourcePool;
  readonly resolve: (lease: PortalResourceLease) => void;
  readonly reject: (error: PortalResourceGateError) => void;
  readonly cleanup: () => void;
}

interface PendingNetworkRequest {
  readonly scope: string;
  readonly host: string;
  readonly limits: BudgetLimits;
  readonly usage: ReturnType<typeof createBudgetUsage>;
  readonly resolve: (permit: BudgetPermit) => void;
  readonly reject: (error: NetworkBudgetError) => void;
  readonly cleanup: () => void;
}

/**
 * Worker-side IPC bridge to the portal's `PortalResourceCoordinator`
 * (spec 10-accounts.md §11.2).
 *
 * Exposes both a `PortalResourceGate` (for `model`, `parsing`, `browser`,
 * `lane1`, `lane2`) and a `NetworkBudgetCoordinator` subclass (for
 * `network:<AccessScope>`) over the library worker's parent IPC channel.
 */
export class IpcPortalResourceClient implements PortalResourceGate {
  private readonly pendingPool = new Map<string, PendingPoolRequest>();
  private readonly activePoolLeases = new Set<string>();
  private readonly pendingNetwork = new Map<string, PendingNetworkRequest>();
  private readonly activeNetworkLeases = new Set<string>();
  private closed = false;
  readonly networkBudget: PortalNetworkBudgetCoordinator;

  constructor(
    private readonly send: (event: PortalResourceClientEvent) => void,
  ) {
    this.networkBudget = new PortalNetworkBudgetCoordinator(this);
  }

  acquire(
    pool: PortalResourcePool,
    signal?: AbortSignal,
  ): Promise<PortalResourceLease> {
    if (this.closed) {
      return Promise.reject(
        new PortalResourceGateError("portal-resource-unavailable"),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new PortalResourceGateError("portal-resource-cancelled"),
      );
    }
    const requestId = randomUUID();
    return new Promise<PortalResourceLease>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pendingPool.get(requestId);
        if (!entry) return;
        this.pendingPool.delete(requestId);
        entry.cleanup();
        this.send({ event: "resource-cancel", request_id: requestId });
        entry.reject(new PortalResourceGateError("portal-resource-cancelled"));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      this.pendingPool.set(requestId, {
        pool,
        resolve,
        reject,
        cleanup,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.send({
        event: "resource-acquire",
        pool,
        request_id: requestId,
      });
    });
  }

  /** Called by `PortalNetworkBudgetCoordinator.acquire`. */
  acquireNetwork(
    scope: string,
    host: string,
    limits: BudgetLimits,
    options: BudgetAcquireOptions = {},
  ): Promise<BudgetPermit> {
    if (this.closed) return Promise.reject(new NetworkBudgetError());
    const checked = validateBudgetTarget(scope, host, limits);
    if (typeof options !== "object" || options === null) {
      throw new NetworkBudgetError();
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
    ) {
      throw new NetworkBudgetError();
    }
    if (
      options.signal !== undefined &&
      !(options.signal instanceof AbortSignal)
    ) {
      throw new NetworkBudgetError();
    }
    if (options.signal?.aborted) {
      return Promise.reject(new NetworkBudgetError());
    }
    const usage = options.usage ?? createBudgetUsage(checked);
    const requestId = randomUUID();
    return new Promise<BudgetPermit>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pendingNetwork.get(requestId);
        if (!entry) return;
        this.pendingNetwork.delete(requestId);
        entry.cleanup();
        this.send({ event: "network-cancel", request_id: requestId });
        entry.reject(new NetworkBudgetError());
      };
      const cleanup = () => {
        options.signal?.removeEventListener("abort", onAbort);
      };
      this.pendingNetwork.set(requestId, {
        scope,
        host,
        limits: checked,
        usage,
        resolve,
        reject,
        cleanup,
      });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.send({
        event: "network-acquire",
        request_id: requestId,
        scope,
        host,
        limits: checked,
        ...(options.timeoutMs === undefined
          ? {}
          : { timeout_ms: options.timeoutMs }),
      });
    });
  }

  applyNetworkRetryAfter(
    scope: string,
    host: string,
    seconds: number,
    limits: BudgetLimits,
  ): void {
    const checked = validateBudgetTarget(scope, host, limits);
    if (
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds < 0
    ) {
      throw new NetworkBudgetError();
    }
    if (this.closed) return;
    this.send({
      event: "network-retry-after",
      scope,
      host,
      seconds,
      limits: checked,
    });
  }

  /** Handle an incoming portal command; returns true if the message belonged to resources. */
  handleCommand(message: Record<string, unknown>): boolean {
    if (message.command === "resource-granted") {
      const requestId =
        typeof message.request_id === "string" ? message.request_id : "";
      const leaseId =
        typeof message.lease_id === "string" ? message.lease_id : "";
      if (!requestId || !leaseId) return true;
      const pending = this.pendingPool.get(requestId);
      if (!pending || this.closed) {
        // Cancel/close raced ahead of the grant; release immediately to avoid leaks.
        this.send({ event: "resource-release", lease_id: leaseId });
        return true;
      }
      this.pendingPool.delete(requestId);
      pending.cleanup();
      this.activePoolLeases.add(leaseId);
      let released = false;
      pending.resolve({
        pool: pending.pool,
        lease_id: leaseId,
        release: () => {
          if (released) return;
          released = true;
          this.activePoolLeases.delete(leaseId);
          if (!this.closed) {
            this.send({ event: "resource-release", lease_id: leaseId });
          }
        },
      });
      return true;
    }

    if (message.command === "resource-denied") {
      const requestId =
        typeof message.request_id === "string" ? message.request_id : "";
      const reason =
        typeof message.reason === "string" ? message.reason : "unavailable";
      const pending = this.pendingPool.get(requestId);
      if (!pending) return true;
      this.pendingPool.delete(requestId);
      pending.cleanup();
      pending.reject(
        new PortalResourceGateError(
          reason === "cancelled"
            ? "portal-resource-cancelled"
            : "portal-resource-unavailable",
        ),
      );
      return true;
    }

    if (message.command === "network-granted") {
      const requestId =
        typeof message.request_id === "string" ? message.request_id : "";
      const leaseId =
        typeof message.lease_id === "string" ? message.lease_id : "";
      if (!requestId || !leaseId) return true;
      const pending = this.pendingNetwork.get(requestId);
      if (!pending || this.closed) {
        this.send({ event: "network-release", lease_id: leaseId });
        return true;
      }
      this.pendingNetwork.delete(requestId);
      pending.cleanup();
      this.activeNetworkLeases.add(leaseId);
      let released = false;
      pending.resolve({
        scope: pending.scope,
        host: pending.host,
        limits: pending.limits,
        consumeResponse: pending.usage.consumeResponse,
        consumeRedirect: pending.usage.consumeRedirect,
        consumeRetry: pending.usage.consumeRetry,
        release: () => {
          if (released) return;
          released = true;
          this.activeNetworkLeases.delete(leaseId);
          if (!this.closed) {
            this.send({ event: "network-release", lease_id: leaseId });
          }
        },
      });
      return true;
    }

    if (message.command === "network-denied") {
      const requestId =
        typeof message.request_id === "string" ? message.request_id : "";
      const pending = this.pendingNetwork.get(requestId);
      if (!pending) return true;
      this.pendingNetwork.delete(requestId);
      pending.cleanup();
      pending.reject(new NetworkBudgetError());
      return true;
    }

    return false;
  }

  closeNetworkOnly(): void {
    for (const [requestId, pending] of this.pendingNetwork) {
      pending.cleanup();
      this.send({ event: "network-cancel", request_id: requestId });
      pending.reject(new NetworkBudgetError());
    }
    this.pendingNetwork.clear();
    for (const leaseId of this.activeNetworkLeases) {
      this.send({ event: "network-release", lease_id: leaseId });
    }
    this.activeNetworkLeases.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pendingPool.values()) {
      pending.cleanup();
      pending.reject(
        new PortalResourceGateError("portal-resource-unavailable"),
      );
    }
    this.pendingPool.clear();
    this.activePoolLeases.clear();
    for (const pending of this.pendingNetwork.values()) {
      pending.cleanup();
      pending.reject(new NetworkBudgetError());
    }
    this.pendingNetwork.clear();
    this.activeNetworkLeases.clear();
  }
}

/**
 * IPC-forwarding `NetworkBudgetCoordinator` subclass injected via
 * `ApplicationOptions.networkBudget` in portal mode.
 *
 * Extends `NetworkBudgetCoordinator` so `instanceof NetworkBudgetCoordinator`
 * boundary checks pass unchanged while every acquire/release/retry-after runs
 * centrally in the portal parent.
 */
export class PortalNetworkBudgetCoordinator extends NetworkBudgetCoordinator {
  private networkClosed = false;

  constructor(private readonly client: IpcPortalResourceClient) {
    super();
  }

  override acquire(
    scope: string,
    host: string,
    limits: BudgetLimits,
    options: BudgetAcquireOptions = {},
  ): Promise<BudgetPermit> {
    if (this.networkClosed) return Promise.reject(new NetworkBudgetError());
    return this.client.acquireNetwork(scope, host, limits, options);
  }

  override applyRetryAfter(
    scope: string,
    host: string,
    seconds: number,
    limits: BudgetLimits,
  ): void {
    if (this.networkClosed) {
      validateBudgetTarget(scope, host, limits);
      if (
        typeof seconds !== "number" ||
        !Number.isFinite(seconds) ||
        seconds < 0
      ) {
        throw new NetworkBudgetError();
      }
      return;
    }
    this.client.applyNetworkRetryAfter(scope, host, seconds, limits);
  }

  override close(): void {
    if (this.networkClosed) return;
    this.networkClosed = true;
    this.client.closeNetworkOnly();
    super.close();
  }
}
