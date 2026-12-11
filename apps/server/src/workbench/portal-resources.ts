import { randomUUID } from "node:crypto";
import { ARCHIVE_LANE_CONCURRENCY } from "../application/jobs/processing.js";
import {
  isPortalResourcePool,
  PORTAL_RESOURCE_POOLS,
  type PortalResourcePool,
} from "../application/portal-gate.js";
import {
  DEFAULT_ACCOUNTS_BROWSER_SESSIONS,
  DEFAULT_ACCOUNTS_MODEL_CONCURRENCY,
  DEFAULT_ACCOUNTS_PARSING_CONCURRENCY,
} from "../configuration/index.js";
import {
  NetworkBudgetCoordinator,
  NetworkBudgetError,
  type BudgetClock,
  type BudgetLimits,
  type BudgetPermit,
} from "../network/budget.js";

export interface PortalResourceLimits {
  readonly model: number;
  readonly parsing: number;
  readonly browser: number;
  readonly lane1?: number;
  readonly lane2?: number;
}

export interface PortalPoolSnapshot {
  readonly limit: number;
  readonly active: number;
  readonly waiting: number;
}

export interface PortalResourcesSnapshot {
  readonly pools: Readonly<Record<PortalResourcePool, PortalPoolSnapshot>>;
}

interface PoolWaiter {
  readonly ownerKey: string;
  readonly accountId: string;
  readonly requestId: string;
  readonly pool: PortalResourcePool;
  readonly resolve: (leaseId: string) => void;
  readonly reject: (reason: string) => void;
  active: boolean;
}

interface ActivePoolLease {
  readonly leaseId: string;
  readonly ownerKey: string;
  readonly accountId: string;
  readonly pool: PortalResourcePool;
}

interface PoolState {
  limit: number;
  readonly active: Map<string, ActivePoolLease>;
  readonly queues: Map<string, PoolWaiter[]>;
  readonly accountOrder: string[];
  lastAccountId: string | undefined;
}

interface PendingNetworkAcquire {
  readonly ownerKey: string;
  readonly requestId: string;
  readonly controller: AbortController;
  settled: boolean;
}

interface ActiveNetworkLease {
  readonly leaseId: string;
  readonly ownerKey: string;
  readonly permit: BudgetPermit;
}

function requestKey(ownerKey: string, requestId: string): string {
  return `${ownerKey}\0${requestId}`;
}

function positiveCapacity(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`Invalid portal pool capacity: ${String(value)}`);
  }
  return value;
}

/**
 * Portal-wide resource gate coordinator (spec 10-accounts.md §11.2).
 *
 * Owns the cross-library concurrency pools (`model`, `parsing`, `browser`,
 * `lane1`, `lane2`) with per-account round-robin fairness (FIFO within each
 * account), and owns the single real `NetworkBudgetCoordinator` for all
 * `network:<AccessScope>` provider/web access rules (ADR 0012).
 *
 * Every lease and pending request is bound to its library worker `ownerKey`
 * so worker crash/exit immediately reclaims all held slots and unblocks others.
 */
export class PortalResourceCoordinator {
  private readonly pools = new Map<PortalResourcePool, PoolState>();
  private readonly pendingPoolWaits = new Map<string, PoolWaiter>();
  private readonly activePoolLeases = new Map<string, ActivePoolLease>();
  private readonly pendingNetworkWaits = new Map<
    string,
    PendingNetworkAcquire
  >();
  private readonly activeNetworkLeases = new Map<string, ActiveNetworkLease>();
  private readonly ownerPoolLeases = new Map<string, Set<string>>();
  private readonly ownerPoolWaits = new Map<string, Set<string>>();
  private readonly ownerNetworkLeases = new Map<string, Set<string>>();
  private readonly ownerNetworkWaits = new Map<string, Set<string>>();
  private readonly networkBudget: NetworkBudgetCoordinator;
  private closed = false;

  constructor(
    options: {
      readonly limits?: Partial<PortalResourceLimits>;
      readonly networkClock?: BudgetClock;
    } = {},
  ) {
    const limits = options.limits ?? {};
    const initial: Record<PortalResourcePool, number> = {
      model: positiveCapacity(limits.model, DEFAULT_ACCOUNTS_MODEL_CONCURRENCY),
      parsing: positiveCapacity(
        limits.parsing,
        DEFAULT_ACCOUNTS_PARSING_CONCURRENCY,
      ),
      browser: positiveCapacity(
        limits.browser,
        DEFAULT_ACCOUNTS_BROWSER_SESSIONS,
      ),
      lane1: positiveCapacity(limits.lane1, ARCHIVE_LANE_CONCURRENCY.lane1),
      lane2: positiveCapacity(limits.lane2, ARCHIVE_LANE_CONCURRENCY.lane2),
    };
    for (const pool of PORTAL_RESOURCE_POOLS) {
      this.pools.set(pool, {
        limit: initial[pool],
        active: new Map(),
        queues: new Map(),
        accountOrder: [],
        lastAccountId: undefined,
      });
    }
    this.networkBudget = new NetworkBudgetCoordinator(options.networkClock);
  }

  /** Refresh configurable system pool capacities (e.g. after admin config apply). */
  updateLimits(
    limits: Partial<
      Pick<PortalResourceLimits, "model" | "parsing" | "browser">
    >,
  ): void {
    if (this.closed) return;
    const entries: readonly (readonly [
      PortalResourcePool,
      number | undefined,
    ])[] = [
      ["model", limits.model],
      ["parsing", limits.parsing],
      ["browser", limits.browser],
    ];
    for (const [pool, next] of entries) {
      if (next === undefined) continue;
      const validated = positiveCapacity(next, next);
      const state = this.pools.get(pool)!;
      state.limit = validated;
      this.pumpPool(pool, state);
    }
  }

  snapshot(): PortalResourcesSnapshot {
    const pools = {} as Record<PortalResourcePool, PortalPoolSnapshot>;
    for (const pool of PORTAL_RESOURCE_POOLS) {
      const state = this.pools.get(pool)!;
      let waiting = 0;
      for (const list of state.queues.values()) waiting += list.length;
      pools[pool] = {
        limit: state.limit,
        active: state.active.size,
        waiting,
      };
    }
    return { pools };
  }

  acquire(input: {
    readonly ownerKey: string;
    readonly accountId: string;
    readonly pool: PortalResourcePool;
    readonly requestId: string;
  }): Promise<string> {
    if (this.closed) return Promise.reject("portal-closed");
    if (!isPortalResourcePool(input.pool))
      return Promise.reject("invalid-pool");
    if (!input.ownerKey || !input.accountId || !input.requestId) {
      return Promise.reject("invalid-request");
    }
    const key = requestKey(input.ownerKey, input.requestId);
    if (this.pendingPoolWaits.has(key)) {
      return Promise.reject("duplicate-request");
    }
    const state = this.pools.get(input.pool)!;
    // Fast path: slot available and nobody is queued ahead.
    if (state.active.size < state.limit && state.accountOrder.length === 0) {
      const leaseId = this.grantPoolSlot(
        state,
        input.pool,
        input.ownerKey,
        input.accountId,
      );
      return Promise.resolve(leaseId);
    }
    return new Promise<string>((resolve, reject) => {
      const waiter: PoolWaiter = {
        ownerKey: input.ownerKey,
        accountId: input.accountId,
        requestId: input.requestId,
        pool: input.pool,
        resolve,
        reject,
        active: true,
      };
      this.pendingPoolWaits.set(key, waiter);
      this.trackSet(this.ownerPoolWaits, input.ownerKey, key);
      let list = state.queues.get(input.accountId);
      if (!list) {
        list = [];
        state.queues.set(input.accountId, list);
        state.accountOrder.push(input.accountId);
      }
      list.push(waiter);
      this.pumpPool(input.pool, state);
    });
  }

  release(ownerKey: string, leaseId: string): boolean {
    const lease = this.activePoolLeases.get(leaseId);
    if (!lease || lease.ownerKey !== ownerKey) return false;
    this.activePoolLeases.delete(leaseId);
    this.untrackSet(this.ownerPoolLeases, ownerKey, leaseId);
    const state = this.pools.get(lease.pool)!;
    state.active.delete(leaseId);
    this.pumpPool(lease.pool, state);
    return true;
  }

  cancel(ownerKey: string, requestId: string): boolean {
    const key = requestKey(ownerKey, requestId);
    const waiter = this.pendingPoolWaits.get(key);
    if (!waiter || !waiter.active) return false;
    this.removePoolWaiter(waiter, "cancelled");
    return true;
  }

  acquireNetwork(input: {
    readonly ownerKey: string;
    readonly accountId: string;
    readonly requestId: string;
    readonly scope: string;
    readonly host: string;
    readonly limits: BudgetLimits;
    readonly timeoutMs?: number;
  }): Promise<string> {
    if (this.closed) return Promise.reject("portal-closed");
    if (!input.ownerKey || !input.accountId || !input.requestId) {
      return Promise.reject("invalid-request");
    }
    const key = requestKey(input.ownerKey, input.requestId);
    if (this.pendingNetworkWaits.has(key)) {
      return Promise.reject("duplicate-request");
    }
    const controller = new AbortController();
    const pending: PendingNetworkAcquire = {
      ownerKey: input.ownerKey,
      requestId: input.requestId,
      controller,
      settled: false,
    };
    this.pendingNetworkWaits.set(key, pending);
    this.trackSet(this.ownerNetworkWaits, input.ownerKey, key);
    return this.networkBudget
      .acquire(input.scope, input.host, input.limits, {
        signal: controller.signal,
        ...(input.timeoutMs === undefined
          ? {}
          : { timeoutMs: input.timeoutMs }),
        accountId: input.accountId,
      })
      .then(
        (permit) => {
          this.pendingNetworkWaits.delete(key);
          this.untrackSet(this.ownerNetworkWaits, input.ownerKey, key);
          if (pending.settled || controller.signal.aborted || this.closed) {
            permit.release();
            throw "cancelled";
          }
          pending.settled = true;
          const leaseId = `net-${randomUUID()}`;
          this.activeNetworkLeases.set(leaseId, {
            leaseId,
            ownerKey: input.ownerKey,
            permit,
          });
          this.trackSet(this.ownerNetworkLeases, input.ownerKey, leaseId);
          return leaseId;
        },
        (error: unknown) => {
          this.pendingNetworkWaits.delete(key);
          this.untrackSet(this.ownerNetworkWaits, input.ownerKey, key);
          pending.settled = true;
          if (controller.signal.aborted) throw "cancelled";
          if (
            error instanceof NetworkBudgetError &&
            error.reason === "budget-backoff"
          ) {
            throw error.retry_after_ms !== undefined
              ? `budget-backoff:${error.retry_after_ms}`
              : "budget-backoff";
          }
          throw "network-budget";
        },
      );
  }

  releaseNetwork(ownerKey: string, leaseId: string): boolean {
    const active = this.activeNetworkLeases.get(leaseId);
    if (!active || active.ownerKey !== ownerKey) return false;
    this.activeNetworkLeases.delete(leaseId);
    this.untrackSet(this.ownerNetworkLeases, ownerKey, leaseId);
    active.permit.release();
    return true;
  }

  cancelNetwork(ownerKey: string, requestId: string): boolean {
    const key = requestKey(ownerKey, requestId);
    const pending = this.pendingNetworkWaits.get(key);
    if (!pending || pending.settled) return false;
    pending.settled = true;
    this.pendingNetworkWaits.delete(key);
    this.untrackSet(this.ownerNetworkWaits, ownerKey, key);
    pending.controller.abort();
    return true;
  }

  applyNetworkRetryAfter(input: {
    readonly scope: string;
    readonly host: string;
    readonly seconds: number;
    readonly limits: BudgetLimits;
  }): void {
    if (this.closed) return;
    this.networkBudget.applyRetryAfter(
      input.scope,
      input.host,
      input.seconds,
      input.limits,
    );
  }

  /**
   * Reclaim every pending wait and active lease owned by a disconnected/exited
   * worker process, immediately pumping waiting accounts on affected pools.
   */
  releaseOwner(ownerKey: string): void {
    const poolWaits = this.ownerPoolWaits.get(ownerKey);
    if (poolWaits) {
      for (const key of [...poolWaits]) {
        const waiter = this.pendingPoolWaits.get(key);
        if (waiter) this.removePoolWaiter(waiter, "owner-exited");
      }
      this.ownerPoolWaits.delete(ownerKey);
    }

    const networkWaits = this.ownerNetworkWaits.get(ownerKey);
    if (networkWaits) {
      for (const key of [...networkWaits]) {
        const pending = this.pendingNetworkWaits.get(key);
        if (pending && !pending.settled) {
          pending.settled = true;
          this.pendingNetworkWaits.delete(key);
          pending.controller.abort();
        }
      }
      this.ownerNetworkWaits.delete(ownerKey);
    }

    const poolLeases = this.ownerPoolLeases.get(ownerKey);
    if (poolLeases) {
      const affectedPools = new Set<PortalResourcePool>();
      for (const leaseId of [...poolLeases]) {
        const lease = this.activePoolLeases.get(leaseId);
        if (!lease) continue;
        this.activePoolLeases.delete(leaseId);
        this.pools.get(lease.pool)!.active.delete(leaseId);
        affectedPools.add(lease.pool);
      }
      this.ownerPoolLeases.delete(ownerKey);
      for (const pool of affectedPools) {
        this.pumpPool(pool, this.pools.get(pool)!);
      }
    }

    const networkLeases = this.ownerNetworkLeases.get(ownerKey);
    if (networkLeases) {
      for (const leaseId of [...networkLeases]) {
        const active = this.activeNetworkLeases.get(leaseId);
        if (!active) continue;
        this.activeNetworkLeases.delete(leaseId);
        active.permit.release();
      }
      this.ownerNetworkLeases.delete(ownerKey);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of [...this.pendingPoolWaits.values()]) {
      this.removePoolWaiter(waiter, "portal-closed");
    }
    this.pendingPoolWaits.clear();
    this.ownerPoolWaits.clear();
    for (const pending of [...this.pendingNetworkWaits.values()]) {
      pending.settled = true;
      pending.controller.abort();
    }
    this.pendingNetworkWaits.clear();
    this.ownerNetworkWaits.clear();
    for (const active of [...this.activeNetworkLeases.values()]) {
      active.permit.release();
    }
    this.activeNetworkLeases.clear();
    this.ownerNetworkLeases.clear();
    for (const state of this.pools.values()) {
      state.active.clear();
      state.queues.clear();
      state.accountOrder.length = 0;
    }
    this.activePoolLeases.clear();
    this.ownerPoolLeases.clear();
    this.networkBudget.close();
  }

  private grantPoolSlot(
    state: PoolState,
    pool: PortalResourcePool,
    ownerKey: string,
    accountId: string,
  ): string {
    const leaseId = `${pool}-${randomUUID()}`;
    const lease: ActivePoolLease = {
      leaseId,
      ownerKey,
      accountId,
      pool,
    };
    state.active.set(leaseId, lease);
    state.lastAccountId = accountId;
    this.activePoolLeases.set(leaseId, lease);
    this.trackSet(this.ownerPoolLeases, ownerKey, leaseId);
    return leaseId;
  }

  private pumpPool(pool: PortalResourcePool, state: PoolState): void {
    if (this.closed) return;
    while (state.active.size < state.limit && state.accountOrder.length > 0) {
      // If another waiting account exists and the head is the account that just
      // received the previous slot (e.g. fast-path immediate grants before another
      // account queued), rotate once so the waiting account gets the next turn.
      if (
        state.accountOrder.length > 1 &&
        state.accountOrder[0] === state.lastAccountId
      ) {
        state.accountOrder.push(state.accountOrder.shift()!);
      }
      const accountId = state.accountOrder.shift()!;
      const list = state.queues.get(accountId);
      if (!list || list.length === 0) {
        state.queues.delete(accountId);
        continue;
      }
      const waiter = list.shift()!;
      if (list.length > 0) {
        state.accountOrder.push(accountId);
      } else {
        state.queues.delete(accountId);
      }
      if (!waiter.active) continue;
      waiter.active = false;
      const key = requestKey(waiter.ownerKey, waiter.requestId);
      this.pendingPoolWaits.delete(key);
      this.untrackSet(this.ownerPoolWaits, waiter.ownerKey, key);
      const leaseId = this.grantPoolSlot(
        state,
        pool,
        waiter.ownerKey,
        waiter.accountId,
      );
      waiter.resolve(leaseId);
    }
  }

  private removePoolWaiter(waiter: PoolWaiter, reason: string): void {
    if (!waiter.active) return;
    waiter.active = false;
    const key = requestKey(waiter.ownerKey, waiter.requestId);
    this.pendingPoolWaits.delete(key);
    this.untrackSet(this.ownerPoolWaits, waiter.ownerKey, key);
    const state = this.pools.get(waiter.pool)!;
    const list = state.queues.get(waiter.accountId);
    if (list) {
      const idx = list.indexOf(waiter);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) {
        state.queues.delete(waiter.accountId);
        const orderIdx = state.accountOrder.indexOf(waiter.accountId);
        if (orderIdx >= 0) state.accountOrder.splice(orderIdx, 1);
      }
    }
    waiter.reject(reason);
  }

  private trackSet(
    map: Map<string, Set<string>>,
    ownerKey: string,
    id: string,
  ): void {
    let set = map.get(ownerKey);
    if (!set) {
      set = new Set();
      map.set(ownerKey, set);
    }
    set.add(id);
  }

  private untrackSet(
    map: Map<string, Set<string>>,
    ownerKey: string,
    id: string,
  ): void {
    const set = map.get(ownerKey);
    if (!set) return;
    set.delete(id);
    if (set.size === 0) map.delete(ownerKey);
  }
}
