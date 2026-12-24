import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  RestartAdmission,
  RestartAdmissionError,
} from "../application/restart-admission.js";
import {
  isPortalResourcePool,
  isQuotaCategory,
  type PortalQuotaCheckResult,
  type PortalUsageReport,
  type QuotaCategory,
} from "../application/portal-gate.js";
import {
  parseConfigurationApplyState,
  type AccountsDataRoot,
  type ConfigurationApplyRequest,
  type ConfigurationApplyState,
} from "@sciretriever/contracts";
import {
  readAccountLayerConfig,
  resetAccountServiceFilesOnDisk,
  resolveAccountServiceAssignments,
  type AccountServiceResetScope,
} from "../configuration/account-layer.js";
import {
  TypeScriptConfigurationOwner,
  type ConfigurationServicesSource,
  type ModelAssignmentEntry,
  type ParsingAssignmentState,
} from "../configuration/owner.js";
import {
  loadConfiguration,
  resolveAccountsDataRoot,
  type OrdinaryConfiguration,
} from "../configuration/index.js";
import { sourceDetails } from "../configuration/sources.js";
import { unmanagedApply } from "../configuration/unmanaged-apply.js";
import { createLogger } from "../logging/index.js";
import { installServerFileLog } from "../logging/file-sink.js";
import type { BudgetClock, BudgetLimits } from "../network/budget.js";
import { CatalogSchemaError } from "../storage/sqlite/schema-path.js";
import { openLockedAccountStore } from "./accounts.js";
import {
  LIBRARY_READY_WAIT_MS,
  waitForLibrarySocket,
  type LibraryAdmissionStepResult,
} from "./library-ready-wait.js";
import { drainTail } from "./drain-tail.js";
import { handleWorkerStartupFailure } from "./upgrade-libraries.js";
import {
  WritingProcess,
  type WritingProcessOptions,
} from "./writing-process.js";
import {
  answerWritingAsk,
  askingWriting,
  type AskWriting,
} from "./writing-ask-ipc.js";
import {
  validateWorkbenchAccess,
  type WorkbenchAccessOptions,
} from "../workbench/access.js";
import {
  ACCOUNT_QUOTA_CATEGORIES,
  computeAgentsUsageAmount,
  localYearMonth,
  type AccountQuotaCategory,
  type AccountRecord,
  type AccountRole,
} from "../workbench/account-store.js";
import { loadAuthAssets } from "../workbench/assets.js";
import {
  checkDataRootFilesystem,
  readDataRootDiskSpace,
  validateAndPrepareDataRoot,
} from "../workbench/data-root-fs.js";
import {
  LibraryStatsService,
  resolveAccountDiskRoots,
} from "../workbench/library-stats.js";
import type { WorkbenchStaticAsset } from "../workbench/http.js";
import {
  PortalSystemConfigurationError,
  startPortalHttp,
  type PortalClientVerification,
  type PortalHttpServer,
  type PortalLibraryResolution,
  type PortalLibraryStatus,
} from "../workbench/portal-http.js";
import { PortalResourceCoordinator } from "../workbench/portal-resources.js";
import {
  PortalSocketDirError,
  resolveAccountSocketPath,
  type PortalSocketRuntimeEnv,
} from "../workbench/socket-path.js";
import {
  acquireHomeLock,
  resolveWebKeyFile,
  WebKeyFileError,
} from "../workbench/web-key.js";

export const WEB_LIFECYCLE_PROTOCOL = 1;
/** Spec §3.3: idle shutdown timeout (30 min) and open member library cap (40, excluding admin). */
export const LIBRARY_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_OPEN_MEMBER_LIBRARIES = 40;
/** Spec §3.2: a library that did not start starts again on a visit, at most this often. */
const START_AGAIN_MS = 10_000;
/** Spec §11.3: hourly month-rollover check for automatic quota resume. */
export const QUOTA_MONTH_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** Spec §12.1: periodic background sweep interval for due (6h+) library disk scans. */
export const LIBRARY_DISK_SWEEP_INTERVAL_MS = 30 * 60 * 1000;

const log = createLogger("web.portal");

export interface WorkerReady {
  readonly event: "ready";
  readonly version: 1;
  readonly generation: number;
  readonly runtime_id: string;
  readonly pid: number;
  readonly port: number;
  readonly binding_revision: string;
  readonly catalog: string;
  readonly listen: string;
  readonly urls: readonly string[];
  readonly key_file: string;
  readonly account_id?: string;
  readonly socket_path?: string;
}

export interface WebWorkerStart {
  readonly command: "start";
  readonly version: 1;
  readonly generation: number;
  readonly runtime_id: string;
  readonly parent_pid: number;
  readonly account_id: string;
  readonly role: AccountRole;
  readonly library_home: string;
  readonly system_home: string;
  readonly socket_path: string;
  readonly portal_host: string;
  readonly portal_port: number;
  readonly portal_origin: string;
  readonly startup_permit: string;
  readonly target_binding_revision: string | null;
  readonly handoff: boolean;
  readonly apply_state: ConfigurationApplyState;
}

export interface WebSupervisorOptions {
  readonly home: string;
  readonly port: number;
  readonly access: WorkbenchAccessOptions;
  readonly signal?: AbortSignal;
  readonly onReady?: (ready: WorkerReady) => void;
  readonly onDiagnostic?: (value: {
    code: string;
    generation: number;
    account_id?: string;
    pid?: number;
    exit_code?: number | null;
    signal?: string | null;
    failure_code?: string;
    reason?: string;
  }) => void;
  /** Internal package/isolated-process seam; the public CLI never accepts a worker path. */
  readonly workerEntry?: string;
  /** Internal test seam: the writing process's entry and least time between two starts. */
  readonly writing?: WritingProcessOptions;
  /** Optional auth page static assets override (defaults to bundled frontend assets). */
  readonly authAssets?: ReadonlyMap<string, WorkbenchStaticAsset>;
  /** Internal test seam: hook inside the initial admin migration transaction before COMMIT. */
  readonly beforeMigrationCommit?: (db: DatabaseSync) => void;
  /** Internal test seam: override `/proc/self/mountinfo` reader for filesystem checks. */
  readonly readMountInfo?: () => Promise<string>;
  /** Internal test seam: override XDG_RUNTIME_DIR / tmpDir / uid for short private socket dir resolution. */
  readonly runtimeEnv?: PortalSocketRuntimeEnv;
  /** Internal test seam: override idle shutdown timeout (default LIBRARY_IDLE_TIMEOUT_MS). */
  readonly idleTimeoutMs?: number;
  /** Internal test seam: override idle/stale sweep interval. */
  readonly idleCheckIntervalMs?: number;
  /** Internal test seam: override open member library cap (default MAX_OPEN_MEMBER_LIBRARIES). */
  readonly maxOpenLibraries?: number;
  /** Internal test seam: injectable clock for the portal's shared NetworkBudgetCoordinator. */
  readonly networkClock?: BudgetClock;
  /** Internal test seam: injectable wall clock for monthly quota buckets & month rollover (§11.3). */
  readonly now?: () => Date;
  /** Internal test seam: override hourly month-rollover check interval (default 1h). */
  readonly monthCheckIntervalMs?: number;
  /** Internal test seam: override minimum auto disk-usage re-measure interval (default 6h, §12.1). */
  readonly diskMeasureIntervalMs?: number;
  /** Internal test seam: override disk walker event-loop batch size (§12.1). */
  readonly diskMeasureBatchSize?: number;
  /** Internal test seam: override periodic due-disk-scan check interval (default 30m). */
  readonly diskStatsCheckIntervalMs?: number;
  readonly retryDelays?: readonly number[];
  readonly pollMs?: number;
  readonly closeWarningMs?: number;
  readonly startupTimeoutMs?: number;
  /** Maximum time requests wait for a starting/restarting library before 503 library-restarting (default 15s). */
  readonly libraryReadyWaitMs?: number;
  /** Internal test seam: override graceful worker stop wait before SIGTERM/SIGKILL escalation. */
  readonly stopTimeoutMs?: number;
  /** Maximum time to wait for queued usage reports to settle before closing accounts.sqlite on shutdown. */
  readonly usageDrainTimeoutMs?: number;
}

interface Inspector {
  blockers: ConfigurationApplyState["blockers"];
  binding_revision: string;
  catalog: string;
  external_busy?: boolean;
}

const sleep = (ms: number) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    timer.unref();
  });

export class WebSupervisorError extends Error {
  constructor(
    readonly code: string,
    readonly reason?: string,
  ) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "WebSupervisorError";
  }
}

export interface PortalSystemConfigErrorInfo {
  readonly code: "system-configuration-invalid";
  readonly reason: string;
  readonly at: string;
}

export interface WebSupervisor {
  readonly ready: WorkerReady;
  readonly state: ConfigurationApplyState;
  readonly accountId: string;
  readonly socketPath: string;
  readonly systemConfigError: PortalSystemConfigErrorInfo | null;
  readonly stopped: Promise<number>;
  close(): Promise<void>;
}

interface ManagedLibraryContext {
  readonly accountId: string;
  readonly role: AccountRole;
  readonly alwaysOn: boolean;
  readonly libraryHome: string;
  readonly systemHome: string;
  readonly socketPath: string;
  readonly entry: string;
  readonly portal: PortalHttpServer;
  readonly resources: PortalResourceCoordinator;
  readonly keyFile: string;
  readonly options: WebSupervisorOptions;
  readonly onOperatorStop: () => void;
  readonly onProtocolFailure: () => void;
  readonly onAdminHandoffApplied?: () => void;
  readonly onAdminConfigPublished?: (
    sections: readonly string[],
  ) => Promise<void>;
  readonly onQuotaCheck: (
    accountId: string,
    category: QuotaCategory,
  ) => Promise<PortalQuotaCheckResult>;
  readonly onUsageReport: (
    accountId: string,
    report: PortalUsageReport,
  ) => Promise<void>;
  readonly onLibraryStats?: (accountId: string, literatures: number) => void;
  readonly askWriting: AskWriting;
}

/**
 * Per-account supervised library process controller.
 * Managed in a Map by account_id inside the portal parent (spec §§3.2–3.5).
 */
class ManagedLibraryProcess {
  readonly accountId: string;
  readonly role: AccountRole;
  readonly alwaysOn: boolean;
  readonly libraryHome: string;
  readonly socketPath: string;

  child: ChildProcess | undefined;
  ready: WorkerReady | undefined;
  generation = 0;
  failed = false;
  failureCode: string | null = null;
  failureReason: string | null = null;
  configStale = false;
  lastRequestedAt = Date.now();
  state: ConfigurationApplyState = {
    ...unmanagedApply(),
    managed: true,
    state: "starting",
  };

  private portalStopping = false;
  private gracefulStopping = false;
  private backingOff = false;
  private committed = false;
  private apply: ConfigurationApplyRequest | undefined;
  private applyCancelled = false;
  private applyRun: Promise<void> | undefined;
  private closingRun: Promise<void> | undefined;
  private locks: {
    intent?: { release(): Promise<void> };
    activity?: { release(): Promise<void> };
  } = {};
  private readonly failures: number[] = [];
  private readonly pendingInspect = new Map<
    string,
    {
      resolve: (v: Inspector) => void;
      reject: (e: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly pendingVerify = new Map<
    string,
    {
      resolve: (v: PortalClientVerification) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly pendingBusy = new Map<
    string,
    {
      resolve: (busy: boolean) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private childExited: Promise<void> = Promise.resolve();
  private childIpcClosed: Promise<void> = Promise.resolve();
  /** Workers that reported ready: they hold a library and are never killed on a stuck stop. */
  private readonly readyWorkers = new WeakSet<ChildProcess>();
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private resolveFirst!: (v: WorkerReady) => void;
  private rejectFirst!: (e: unknown) => void;
  readonly firstReady: Promise<WorkerReady>;
  private firstSettled = false;
  startupWaiter: Promise<string | null> | undefined;
  private resolveStartupWaiter: ((socket: string | null) => void) | undefined;
  private hasBeenReady = false;
  private launchedAt = 0;
  /** Monotonic epoch incremented on reopen() so a stale failing worker's exit cannot re-mark failed. */
  private reopenEpoch = 0;
  private autoUpgradeAttempted = false;
  private autoUpgrade: ReturnType<typeof handleWorkerStartupFailure> = null;

  constructor(private readonly ctx: ManagedLibraryContext) {
    this.accountId = ctx.accountId;
    this.role = ctx.role;
    this.alwaysOn = ctx.alwaysOn;
    this.libraryHome = ctx.libraryHome;
    this.socketPath = ctx.socketPath;
    this.firstReady = new Promise<WorkerReady>((done, fail) => {
      this.resolveFirst = (v) => {
        this.firstSettled = true;
        done(v);
      };
      this.rejectFirst = (e) => {
        if (this.firstSettled) return;
        this.firstSettled = true;
        fail(e);
      };
    });
    // Avoid unhandled rejection if caller fails before awaiting firstReady.
    this.firstReady.catch(() => undefined);
  }

  get isOpen(): boolean {
    return (
      !this.portalStopping &&
      !this.gracefulStopping &&
      this.child !== undefined &&
      this.ready !== undefined &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  get isClosing(): boolean {
    return this.gracefulStopping || this.closingRun !== undefined;
  }

  get isStarting(): boolean {
    return (
      !this.portalStopping &&
      !this.gracefulStopping &&
      (this.startupWaiter !== undefined || this.backingOff)
    );
  }

  get isActiveSlot(): boolean {
    return (
      !this.portalStopping &&
      !this.gracefulStopping &&
      (this.isOpen || this.isStarting || this.backingOff)
    );
  }

  touch(): void {
    this.lastRequestedAt = Date.now();
  }

  private clearStartupTimer(): void {
    if (this.startupTimer !== undefined) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
  }

  private async waitForChildExit(
    worker: ChildProcess | undefined,
    graceMs: number,
  ): Promise<void> {
    const isAlive = () =>
      worker !== undefined &&
      worker.exitCode === null &&
      worker.signalCode === null;
    const raceTimeout = async (ms: number): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          this.childExited.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), ms);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    // A worker that served a library is only reported when its stop hangs,
    // never killed (01 4.3.3, spec 10 3.4). Only one that never became
    // ready (a failed start) is escalated, so the portal does not hang.
    if (worker !== undefined && this.readyWorkers.has(worker)) {
      if (!(await raceTimeout(graceMs)))
        this.diagnostic(
          "web-worker-stop-stuck",
          undefined,
          undefined,
          worker.pid,
        );
      await this.childExited;
      await Promise.race([this.childIpcClosed, sleep(500)]);
      return;
    }
    if (await raceTimeout(graceMs)) {
      await Promise.race([this.childIpcClosed, sleep(500)]);
      return;
    }
    if (isAlive()) {
      try {
        worker!.kill("SIGTERM");
      } catch {
        // Process already exited.
      }
      if (await raceTimeout(1500)) return;
    }
    if (isAlive()) {
      try {
        worker!.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      await raceTimeout(1000);
    }
  }

  private diagnostic(
    code: string,
    exit_code?: number | null,
    signal?: string | null,
    pid?: number,
    extra?: { readonly failure_code?: string; readonly reason?: string },
  ) {
    this.ctx.options.onDiagnostic?.({
      code,
      generation: this.generation,
      account_id: this.accountId,
      ...(pid === undefined ? {} : { pid }),
      ...(exit_code === undefined ? {} : { exit_code }),
      ...(signal === undefined ? {} : { signal }),
      ...(extra?.failure_code ? { failure_code: extra.failure_code } : {}),
      ...(extra?.reason ? { reason: extra.reason } : {}),
    });
  }

  private ensureStartupWaiter() {
    if (!this.startupWaiter) {
      this.startupWaiter = new Promise<string | null>((resolve) => {
        this.resolveStartupWaiter = resolve;
      });
    }
  }

  private settleStartupWaiter(socketPath: string | null) {
    const resolve = this.resolveStartupWaiter;
    this.resolveStartupWaiter = undefined;
    this.startupWaiter = undefined;
    resolve?.(socketPath);
  }

  private post(worker: ChildProcess, message: object): boolean {
    if (!worker.connected) return false;
    const failed = () => {
      if (worker !== this.child || this.portalStopping || this.gracefulStopping)
        return;
      this.diagnostic("web-ipc-disconnected");
      this.rejectFirst(new WebSupervisorError("web-ipc-disconnected"));
      if (this.alwaysOn) this.ctx.onProtocolFailure();
      else {
        this.failed = true;
        this.settleStartupWaiter(null);
      }
    };
    try {
      worker.send(message, (error) => {
        if (error) failed();
      });
      return true;
    } catch {
      failed();
      return false;
    }
  }

  private send(message: object) {
    if (!this.child || !this.post(this.child, message))
      throw new WebSupervisorError("web-ipc-disconnected");
  }

  private update(changes: Partial<ConfigurationApplyState>) {
    this.state = parseConfigurationApplyState({
      ...this.state,
      ...changes,
      updated_at: new Date().toISOString(),
    });
    if (this.child) {
      this.post(this.child, {
        command: "state",
        version: 1,
        generation: this.generation,
        state: this.state,
      });
    }
  }

  private async releaseLocks() {
    const held = this.locks;
    this.locks = {};
    await held.activity?.release();
    await held.intent?.release();
  }

  private inspect(): Promise<Inspector> {
    const nonce = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInspect.delete(nonce);
        reject(new WebSupervisorError("web-inspect-timeout"));
      }, 10000);
      this.pendingInspect.set(nonce, { resolve, reject, timer });
      this.send({
        command: "inspect",
        version: 1,
        generation: this.generation,
        nonce,
      });
    });
  }

  private cancelPending() {
    for (const p of this.pendingInspect.values()) {
      clearTimeout(p.timer);
      p.reject(new WebSupervisorError("web-worker-exited"));
    }
    this.pendingInspect.clear();
    for (const p of this.pendingVerify.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, reason: "library-unavailable" });
    }
    this.pendingVerify.clear();
    for (const p of this.pendingBusy.values()) {
      clearTimeout(p.timer);
      p.resolve(false);
    }
    this.pendingBusy.clear();
  }

  private failApply(code: string) {
    this.apply = undefined;
    this.committed = false;
    this.update({
      state: "failed",
      can_cancel: false,
      problem: {
        display: "error",
        technical_details: sourceDetails(code, "apply"),
      },
    });
    this.diagnostic(code);
  }

  /**
   * `auto`: nobody asked for this moment, so whatever is found under way goes
   * first. The locks are given back and the worker waits for idle again.
   */
  private async handoff(request: ConfigurationApplyRequest, auto: boolean) {
    const current = () =>
      !this.applyCancelled &&
      !this.portalStopping &&
      !this.gracefulStopping &&
      this.apply?.request_id === request.request_id;
    const giveBack = async (changes: Partial<ConfigurationApplyState> = {}) => {
      await this.releaseLocks();
      if (!current()) return;
      this.apply = undefined;
      this.update({ ...changes, state: "pending" });
    };
    const stale = () =>
      auto ? giveBack() : this.failApply("configuration-apply-target-stale");
    try {
      const initial = await this.inspect();
      if (!current()) return;
      if (initial.binding_revision !== request.target_binding_revision)
        return await stale();
      const gate = new RestartAdmission(this.libraryHome, [
        this.ready!.catalog,
        initial.catalog,
      ]);
      for (;;) {
        if (!current()) return;
        try {
          this.locks.intent = await gate.acquire("intent", "exclusive");
          break;
        } catch (error) {
          if (!(error instanceof RestartAdmissionError)) throw error;
          if (auto) return await giveBack();
          await sleep(this.ctx.options.pollMs ?? 100);
        }
      }
      if (!current()) return;
      this.update({ state: "waiting", can_cancel: !auto });
      for (;;) {
        if (!current()) return;
        const snapshot = await this.inspect();
        if (!current()) return;
        if (snapshot.binding_revision !== request.target_binding_revision)
          return await stale();
        this.update({ blockers: snapshot.blockers });
        if (
          Object.values(snapshot.blockers).some((n) => n > 0) ||
          snapshot.external_busy
        ) {
          if (auto) return await giveBack({ blockers: snapshot.blockers });
          await sleep(this.ctx.options.pollMs ?? 100);
          continue;
        }
        try {
          this.locks.activity = await gate.acquire("activity", "exclusive");
        } catch (error) {
          if (!(error instanceof RestartAdmissionError)) throw error;
          if (auto) return await giveBack();
          await sleep(this.ctx.options.pollMs ?? 100);
          continue;
        }
        if (!current()) return;
        this.update({ state: "draining" });
        const final = await this.inspect();
        if (!current()) return;
        if (final.binding_revision !== request.target_binding_revision)
          return await stale();
        if (
          Object.values(final.blockers).some((n) => n > 0) ||
          final.external_busy
        ) {
          if (auto) return await giveBack({ blockers: final.blockers });
          await this.locks.activity.release();
          delete this.locks.activity;
          if (!current()) return;
          this.update({ state: "waiting", blockers: final.blockers });
          continue;
        }
        this.committed = true;
        this.update({ state: "stopping", can_cancel: false });
        this.send({
          command: "commit",
          version: 1,
          generation: this.generation,
          request_id: request.request_id,
          target_binding_revision: request.target_binding_revision,
        });
        const warning = setTimeout(() => {
          this.update({
            state: "failed",
            problem: {
              display: "error",
              technical_details: sourceDetails(
                "configuration-apply-close-stalled",
                "apply",
              ),
            },
          });
          this.diagnostic("configuration-apply-close-stalled");
        }, this.ctx.options.closeWarningMs ?? 30000);
        await this.childExited;
        clearTimeout(warning);
        return;
      }
    } catch {
      if (current()) this.failApply("configuration-apply-handoff-failed");
    } finally {
      if (!this.committed) await this.releaseLocks();
    }
  }

  /** Ask the live library worker whether it is currently busy (spec §3.3). */
  queryBusy(): Promise<boolean> {
    if (this.portalStopping || this.gracefulStopping)
      return Promise.resolve(false);
    if (this.isStarting || this.backingOff) return Promise.resolve(true);
    if (!this.isOpen || !this.child) return Promise.resolve(false);
    const nonce = randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingBusy.delete(nonce);
        // Conservative on timeout: treat as busy so we don't kill an active worker.
        resolve(true);
      }, 5000);
      this.pendingBusy.set(nonce, { resolve, timer });
      const sent = this.post(this.child!, {
        command: "busy",
        version: 1,
        generation: this.generation,
        nonce,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingBusy.delete(nonce);
        resolve(false);
      }
    });
  }

  async status(): Promise<PortalLibraryStatus> {
    const open = this.isOpen;
    const busy = open ? await this.queryBusy() : false;
    return {
      open,
      busy,
      failed: this.failed,
      ...(this.failed && this.failureCode
        ? {
            failure_code: this.failureCode,
            failure_reason: this.failureReason,
          }
        : {}),
    };
  }

  waitChildExit(): Promise<void> {
    return this.childExited;
  }

  /** To the library's process, when it is open. */
  tell(command: string, fields: object = {}): void {
    if (!this.isOpen || !this.child) return;
    this.post(this.child, {
      command,
      version: 1,
      generation: this.generation,
      ...fields,
    });
  }

  verifyClient(
    sessionId: string,
    clientId: string,
    csrf?: string,
  ): Promise<PortalClientVerification> {
    if (!this.isOpen || !this.child || this.failed) {
      return Promise.resolve({ ok: false, reason: "library-unavailable" });
    }
    const nonce = randomUUID();
    return new Promise<PortalClientVerification>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingVerify.delete(nonce);
        resolve({ ok: false, reason: "library-unavailable" });
      }, 5000);
      this.pendingVerify.set(nonce, { resolve, timer });
      const sent = this.post(this.child!, {
        command: "verify-client",
        version: 1,
        generation: this.generation,
        nonce,
        session_id: sessionId,
        client_id: clientId,
        ...(csrf === undefined ? {} : { csrf }),
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingVerify.delete(nonce);
        resolve({ ok: false, reason: "library-unavailable" });
      }
    });
  }

  launch(handoffBootstrap: boolean, target: string | null): void {
    if (this.portalStopping || this.gracefulStopping) return;
    this.backingOff = false;
    this.failed = false;
    this.failureCode = null;
    this.failureReason = null;
    this.configStale = false;
    this.ready = undefined;
    this.touch();
    this.launchedAt = Date.now();
    this.generation++;
    const generation = this.generation;
    const launchEpoch = this.reopenEpoch;
    const ownerKey = `${this.accountId}:${generation}`;
    const runtimeId = randomUUID();
    const startupPermit = randomUUID();
    let permitConsumed = false;
    this.ensureStartupWaiter();
    this.update({
      state: "starting",
      runtime_id: runtimeId,
      generation,
      can_cancel: false,
    });
    let startupFailed = false,
      autoUpgradeHandled = false,
      operatorStopped = false,
      workerReady = false;
    const worker = fork(this.ctx.entry, [], {
      execPath: process.execPath,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "json",
      env: process.env,
    });
    this.child = worker;
    this.clearStartupTimer();
    const startupTimer = setTimeout(() => {
      if (this.startupTimer === startupTimer) this.startupTimer = undefined;
      startupFailed = true;
      this.failureCode ??= "web-startup-timeout";
      this.failureReason ??= "文献库启动超时。";
      log.error("library-startup-timeout", {
        account_id: this.accountId,
        generation,
        failure_code: this.failureCode,
        failure_reason: this.failureReason,
      });
      this.diagnostic("web-startup-timeout", undefined, undefined, undefined, {
        failure_code: this.failureCode,
        reason: this.failureReason,
      });
      this.settleStartupWaiter(null);
      this.rejectFirst(
        new WebSupervisorError(this.failureCode, this.failureReason),
      );
      if (this.alwaysOn && !this.hasBeenReady) this.ctx.onProtocolFailure();
      else {
        this.failed = true;
        this.post(worker, { command: "stop", version: 1, generation });
      }
    }, this.ctx.options.startupTimeoutMs ?? 60000);
    startupTimer.unref();
    this.startupTimer = startupTimer;

    let resolveExit!: () => void;
    this.childExited = new Promise<void>((done) => {
      resolveExit = done;
    });
    let resolveIpcClosed!: () => void;
    this.childIpcClosed = new Promise<void>((done) => {
      resolveIpcClosed = done;
    });

    worker.on("message", (unknownMessage: unknown) => {
      const isTrailingUsage =
        Boolean(unknownMessage) &&
        typeof unknownMessage === "object" &&
        !Array.isArray(unknownMessage) &&
        (unknownMessage as Record<string, unknown>).event === "usage" &&
        this.child === undefined &&
        generation === this.generation;
      if (worker !== this.child && !isTrailingUsage) return;
      const message = unknownMessage as Record<string, unknown> | null;
      if (message?.version !== 1 || message.generation !== generation) {
        this.clearStartupTimer();
        startupFailed = true;
        this.diagnostic("web-ipc-invalid");
        this.settleStartupWaiter(null);
        this.rejectFirst(new WebSupervisorError("web-ipc-invalid"));
        if (this.alwaysOn) this.ctx.onProtocolFailure();
        else {
          this.failed = true;
          this.post(worker, { command: "stop", version: 1, generation });
        }
        return;
      }
      if (message.event === "ready") {
        this.clearStartupTimer();
        if (this.portalStopping || this.gracefulStopping) {
          this.post(worker, { command: "stop", version: 1, generation });
          return;
        }
        if (
          permitConsumed ||
          message.startup_permit !== startupPermit ||
          message.account_id !== this.accountId ||
          message.socket_path !== this.socketPath ||
          message.pid !== worker.pid ||
          message.runtime_id !== runtimeId ||
          (target !== null && message.binding_revision !== target) ||
          typeof message.catalog !== "string" ||
          !message.catalog.startsWith("/") ||
          typeof message.binding_revision !== "string"
        ) {
          startupFailed = true;
          this.diagnostic("web-ready-mismatch");
          this.settleStartupWaiter(null);
          this.rejectFirst(new WebSupervisorError("web-ready-mismatch"));
          if (this.alwaysOn) this.ctx.onProtocolFailure();
          else {
            this.failed = true;
            this.post(worker, { command: "stop", version: 1, generation });
          }
          return;
        }
        permitConsumed = true;
        const r: WorkerReady = {
          event: "ready",
          version: 1,
          generation,
          runtime_id: runtimeId,
          pid: worker.pid!,
          port: this.ctx.portal.port,
          binding_revision: message.binding_revision,
          catalog: message.catalog,
          listen: this.ctx.portal.listenAddress,
          urls: this.ctx.portal.urls,
          key_file: this.ctx.keyFile,
          account_id: this.accountId,
          socket_path: this.socketPath,
        };
        workerReady = true;
        this.autoUpgradeAttempted = false;
        this.readyWorkers.add(worker);
        this.hasBeenReady = true;
        this.ready = r;
        this.diagnostic("web-worker-ready", undefined, undefined, r.pid);
        this.touch();
        // Also when its first start after the commit failed and a later one did not.
        const applied = handoffBootstrap || this.committed;
        this.update({
          state: applied ? "applied" : "idle",
          current_binding_revision: r.binding_revision,
          runtime_id: runtimeId,
          generation,
          problem: null,
        });
        this.apply = undefined;
        this.committed = false;
        void this.releaseLocks().then(
          () => {
            this.send({ command: "open", version: 1, generation });
            this.settleStartupWaiter(this.socketPath);
            if (this.alwaysOn) {
              this.ctx.options.onReady?.(r);
              if (applied) this.ctx.onAdminHandoffApplied?.();
            }
            this.resolveFirst(r);
          },
          () => {
            this.diagnostic("web-handoff-release-failed");
            this.settleStartupWaiter(null);
            if (this.alwaysOn) this.ctx.onProtocolFailure();
            else this.failed = true;
          },
        );
      } else if (message.event === "resource-acquire") {
        const requestId =
          typeof message.request_id === "string" ? message.request_id : "";
        if (!requestId || !isPortalResourcePool(message.pool)) {
          if (requestId) {
            this.post(worker, {
              command: "resource-denied",
              version: 1,
              generation,
              request_id: requestId,
              reason: "invalid-request",
            });
          }
          return;
        }
        void this.ctx.resources
          .acquire({
            ownerKey,
            accountId: this.accountId,
            pool: message.pool,
            requestId,
          })
          .then(
            (leaseId) => {
              if (
                worker !== this.child ||
                !worker.connected ||
                !this.post(worker, {
                  command: "resource-granted",
                  version: 1,
                  generation,
                  request_id: requestId,
                  lease_id: leaseId,
                })
              ) {
                this.ctx.resources.release(ownerKey, leaseId);
              }
            },
            (reason: unknown) => {
              if (worker === this.child && worker.connected) {
                this.post(worker, {
                  command: "resource-denied",
                  version: 1,
                  generation,
                  request_id: requestId,
                  reason: typeof reason === "string" ? reason : "unavailable",
                });
              }
            },
          );
      } else if (message.event === "resource-release") {
        if (typeof message.lease_id === "string" && message.lease_id.length) {
          this.ctx.resources.release(ownerKey, message.lease_id);
        }
      } else if (message.event === "resource-cancel") {
        if (
          typeof message.request_id === "string" &&
          message.request_id.length
        ) {
          this.ctx.resources.cancel(ownerKey, message.request_id);
        }
      } else if (message.event === "network-acquire") {
        const requestId =
          typeof message.request_id === "string" ? message.request_id : "";
        const scope = typeof message.scope === "string" ? message.scope : "";
        const host = typeof message.host === "string" ? message.host : "";
        const limits =
          message.limits &&
          typeof message.limits === "object" &&
          !Array.isArray(message.limits)
            ? (message.limits as BudgetLimits)
            : null;
        const timeoutMs =
          typeof message.timeout_ms === "number"
            ? message.timeout_ms
            : undefined;
        if (!requestId || !scope || !host || !limits) {
          if (requestId) {
            this.post(worker, {
              command: "network-denied",
              version: 1,
              generation,
              request_id: requestId,
              reason: "invalid-request",
            });
          }
          return;
        }
        void this.ctx.resources
          .acquireNetwork({
            ownerKey,
            accountId: this.accountId,
            requestId,
            scope,
            host,
            limits,
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
          })
          .then(
            (leaseId) => {
              if (
                worker !== this.child ||
                !worker.connected ||
                !this.post(worker, {
                  command: "network-granted",
                  version: 1,
                  generation,
                  request_id: requestId,
                  lease_id: leaseId,
                })
              ) {
                this.ctx.resources.releaseNetwork(ownerKey, leaseId);
              }
            },
            (reason: unknown) => {
              if (worker === this.child && worker.connected) {
                this.post(worker, {
                  command: "network-denied",
                  version: 1,
                  generation,
                  request_id: requestId,
                  reason:
                    typeof reason === "string" ? reason : "network-budget",
                });
              }
            },
          );
      } else if (message.event === "network-release") {
        if (typeof message.lease_id === "string" && message.lease_id.length) {
          this.ctx.resources.releaseNetwork(ownerKey, message.lease_id);
        }
      } else if (message.event === "network-cancel") {
        if (
          typeof message.request_id === "string" &&
          message.request_id.length
        ) {
          this.ctx.resources.cancelNetwork(ownerKey, message.request_id);
        }
      } else if (message.event === "network-retry-after") {
        if (
          typeof message.scope === "string" &&
          typeof message.host === "string" &&
          typeof message.seconds === "number" &&
          message.limits &&
          typeof message.limits === "object" &&
          !Array.isArray(message.limits)
        ) {
          try {
            this.ctx.resources.applyNetworkRetryAfter({
              scope: message.scope,
              host: message.host,
              seconds: message.seconds,
              limits: message.limits as BudgetLimits,
            });
          } catch {
            // Ignore malformed retry-after reports from worker IPC.
          }
        }
      } else if (message.event === "quota-check") {
        const requestId =
          typeof message.request_id === "string" ? message.request_id : "";
        if (!requestId || !isQuotaCategory(message.category)) {
          if (requestId) {
            this.post(worker, {
              command: "quota-check-result",
              version: 1,
              generation,
              request_id: requestId,
              allowed: false,
              used: 0,
              limit: 0,
            });
          }
          return;
        }
        void this.ctx.onQuotaCheck(this.accountId, message.category).then(
          (res) => {
            if (worker === this.child && worker.connected) {
              this.post(worker, {
                command: "quota-check-result",
                version: 1,
                generation,
                request_id: requestId,
                allowed: res.allowed,
                used: res.used,
                limit: res.limit,
                ...(res.reason ? { reason: res.reason } : {}),
              });
            }
          },
          () => {
            if (worker === this.child && worker.connected) {
              this.post(worker, {
                command: "quota-check-result",
                version: 1,
                generation,
                request_id: requestId,
                allowed: false,
                used: 0,
                limit: 0,
              });
            }
          },
        );
      } else if (message.event === "usage") {
        const jobId =
          typeof message.job_id === "string" ? message.job_id : null;
        const literatureId =
          typeof message.literature_id === "string"
            ? message.literature_id
            : null;
        const step = typeof message.step === "string" ? message.step : null;
        if (
          message.category === "agents" &&
          typeof message.model_ref === "string" &&
          typeof message.input_tokens === "number" &&
          typeof message.output_tokens === "number"
        ) {
          void this.ctx
            .onUsageReport(this.accountId, {
              category: "agents",
              model_ref: message.model_ref,
              input_tokens: message.input_tokens,
              output_tokens: message.output_tokens,
              job_id: jobId,
              literature_id: literatureId,
              step,
            })
            .catch((error: unknown) => {
              log.warn("usage-report-failed", {
                account_id: this.accountId,
                category: "agents",
                reason: error instanceof Error ? error.message : String(error),
              });
            });
        } else if (
          message.category === "parsing" &&
          typeof message.pages === "number"
        ) {
          void this.ctx
            .onUsageReport(this.accountId, {
              category: "parsing",
              pages: message.pages,
              job_id: jobId,
              literature_id: literatureId,
              step,
            })
            .catch((error: unknown) => {
              log.warn("usage-report-failed", {
                account_id: this.accountId,
                category: "parsing",
                reason: error instanceof Error ? error.message : String(error),
              });
            });
        }
      } else if (message.event === "writing-ask") {
        void answerWritingAsk(message, (request) =>
          this.ctx.askWriting(this.accountId, request),
        ).then((answer) => {
          if (answer && worker === this.child)
            this.post(worker, { version: 1, generation, ...answer });
        });
      } else if (message.event === "library-stats") {
        if (
          typeof message.literatures === "number" &&
          Number.isSafeInteger(message.literatures) &&
          message.literatures >= 0
        ) {
          this.ctx.onLibraryStats?.(this.accountId, message.literatures);
        }
      } else if (message.event === "verify-client-result") {
        const id = String(message.nonce);
        const pending = this.pendingVerify.get(id);
        if (!pending) return;
        this.pendingVerify.delete(id);
        clearTimeout(pending.timer);
        if (message.ok === true) {
          pending.resolve({ ok: true });
        } else {
          const reason =
            message.reason === "csrf-required"
              ? "csrf-required"
              : "client-required";
          pending.resolve({ ok: false, reason });
        }
      } else if (message.event === "busy-result") {
        const id = String(message.nonce);
        const pending = this.pendingBusy.get(id);
        if (!pending) return;
        this.pendingBusy.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(message.busy === true);
      } else if (message.event === "inspect-result") {
        const id = String(message.nonce);
        const p = this.pendingInspect.get(id);
        if (!p) return;
        this.pendingInspect.delete(id);
        clearTimeout(p.timer);
        const v = message.inspection as Inspector;
        if (
          !v ||
          !v.blockers ||
          Object.keys(v.blockers).sort().join() !==
            ["queued", "running", "foreground", "probes", "browser_transfers"]
              .sort()
              .join() ||
          Object.values(v.blockers).some(
            (n) => !Number.isSafeInteger(n) || n < 0,
          ) ||
          typeof v.binding_revision !== "string" ||
          typeof v.catalog !== "string"
        )
          p.reject(new WebSupervisorError("web-inspection-invalid"));
        else p.resolve(v);
      } else if (message.event === "inspect-failed") {
        const id = String(message.nonce);
        const p = this.pendingInspect.get(id);
        if (p) {
          this.pendingInspect.delete(id);
          clearTimeout(p.timer);
          p.reject(new WebSupervisorError("web-inspection-failed"));
        }
      } else if (message.event === "apply") {
        // Spec §§3.5, 10.3: each library process coordinates its own generation handoff;
        // only admin handoff marks other libraries stale (in ready handler).
        const request = message.request as ConfigurationApplyRequest,
          auto = message.auto === true;
        if (
          !request ||
          request.runtime_id !== runtimeId ||
          typeof request.request_id !== "string" ||
          typeof request.target_binding_revision !== "string"
        )
          return;
        if (this.apply) {
          if (
            this.apply.target_binding_revision !==
            request.target_binding_revision
          )
            this.diagnostic("web-apply-conflict");
          return;
        }
        this.apply = request;
        this.applyCancelled = false;
        this.committed = false;
        this.update({
          state: "waiting",
          request_id: request.request_id,
          target_binding_revision: request.target_binding_revision,
          can_cancel: !auto,
          problem: null,
          reason: null,
        });
        this.applyRun = (
          this.applyRun?.catch(() => undefined) ?? Promise.resolve()
        ).then(() => this.handoff(request, auto));
        void this.applyRun.catch(() => undefined);
      } else if (message.event === "system-config-published") {
        const nonce = typeof message.nonce === "string" ? message.nonce : "";
        const sections = Array.isArray(message.sections)
          ? message.sections.filter((s): s is string => typeof s === "string")
          : [];
        void Promise.resolve(this.ctx.onAdminConfigPublished?.(sections))
          .catch(() => undefined)
          .finally(() => {
            this.post(worker, {
              command: "system-config-published-ack",
              version: 1,
              generation,
              nonce,
            });
          });
      } else if (message.event === "cancel") {
        const request = message.request as { request_id?: unknown };
        const accepted =
          !!this.apply &&
          this.apply.request_id === request?.request_id &&
          !this.committed;
        if (accepted) {
          this.applyCancelled = true;
          this.apply = undefined;
          this.update({ state: "cancelled", can_cancel: false });
        }
        this.post(worker, {
          command: "cancel-result",
          version: 1,
          generation,
          nonce: message.nonce,
          accepted,
        });
      } else if (message.event === "startup-failed") {
        autoUpgradeHandled = this.handleStartupFailed(
          worker,
          generation,
          launchEpoch,
          handoffBootstrap,
          target,
          message,
        );
        startupFailed = !autoUpgradeHandled;
      } else if (message.event === "operator-stop") {
        operatorStopped = true;
        if (this.alwaysOn) {
          this.portalStopping = true;
          this.ctx.onOperatorStop();
        } else {
          this.gracefulStopping = true;
        }
      } else if (message.event === "close-failed") {
        this.diagnostic("web-close-failed");
        this.update({
          state: "failed",
          can_cancel: false,
          problem: {
            display: "error",
            technical_details: sourceDetails("web-close-failed", "apply"),
          },
        });
        if (this.alwaysOn) {
          this.portalStopping = true;
          this.ctx.onProtocolFailure();
        } else {
          this.failed = true;
        }
      } else {
        startupFailed = true;
        this.diagnostic("web-ipc-invalid");
        this.settleStartupWaiter(null);
        this.rejectFirst(new WebSupervisorError("web-ipc-invalid"));
        if (this.alwaysOn) this.ctx.onProtocolFailure();
        else this.failed = true;
      }
    });

    worker.once("disconnect", () => {
      resolveIpcClosed();
      this.ctx.resources.releaseOwner(ownerKey);
    });
    worker.once("close", () => {
      resolveIpcClosed();
    });

    worker.once("error", () => {
      resolveIpcClosed();
      this.clearStartupTimer();
      this.ctx.resources.releaseOwner(ownerKey);
      startupFailed = true;
      if (this.child === worker) {
        this.child = undefined;
      }
      if (launchEpoch === this.reopenEpoch) {
        this.failed = true;
        this.failureCode ??= "web-worker-start-failed";
        this.failureReason ??= "Library worker process failed to launch.";
      }
      this.diagnostic(
        "web-worker-start-failed",
        undefined,
        undefined,
        undefined,
        {
          failure_code: this.failureCode ?? "web-worker-start-failed",
          reason:
            this.failureReason ?? "Library worker process failed to launch.",
        },
      );
      this.settleStartupWaiter(null);
      this.rejectFirst(
        new WebSupervisorError(
          this.failureCode ?? "web-worker-start-failed",
          this.failureReason ?? "Library worker process failed to launch.",
        ),
      );
    });

    worker.once("exit", (code, signal) => {
      resolveExit();
      this.ctx.resources.releaseOwner(ownerKey);
      if (autoUpgradeHandled) return;
      if (launchEpoch !== this.reopenEpoch) {
        if (worker === this.child) {
          this.clearStartupTimer();
          this.cancelPending();
          this.child = undefined;
          this.settleStartupWaiter(null);
          void this.releaseLocks();
        }
        return;
      }
      this.clearStartupTimer();
      this.cancelPending();
      if (worker !== this.child && !startupFailed) return;
      if (worker === this.child) this.child = undefined;
      if (
        !workerReady &&
        !this.portalStopping &&
        !this.gracefulStopping &&
        !operatorStopped
      )
        startupFailed = true;
      const planned =
        this.committed && !!this.apply && code === 75 && signal === null;
      this.diagnostic(
        planned ? "web-apply-exit" : "web-worker-exit",
        code,
        signal,
      );
      if (this.portalStopping || this.gracefulStopping || operatorStopped) {
        this.ready = undefined;
        this.settleStartupWaiter(null);
        void this.releaseLocks();
        if (this.portalStopping || operatorStopped) {
          this.rejectFirst(new WebSupervisorError("web-stopped-before-ready"));
        }
        return;
      }
      if (startupFailed) {
        this.failed = true;
        this.failureCode ??= "web-startup-failed";
        this.failureReason ??=
          "Library process exited unexpectedly during startup.";
        this.ready = undefined;
        this.settleStartupWaiter(null);
        void this.releaseLocks();
        if (!this.firstSettled) {
          this.rejectFirst(
            new WebSupervisorError(
              this.failureCode ?? "web-startup-failed",
              this.failureReason ?? undefined,
            ),
          );
        }
        return;
      }
      if (planned) {
        const next = this.apply!.target_binding_revision;
        this.launch(true, next);
        return;
      }
      this.committed = false;
      this.apply = undefined;
      this.ready = undefined;
      this.backingOff = true;
      this.ensureStartupWaiter();
      void this.releaseLocks().then(async () => {
        const now = Date.now();
        while (this.failures[0] !== undefined && now - this.failures[0] > 60000)
          this.failures.shift();
        if (this.failures.length >= 3) {
          this.backingOff = false;
          this.failed = true;
          this.failureCode = "web-crash-limit";
          this.failureReason =
            "Library process exited repeatedly and was stopped.";
          this.settleStartupWaiter(null);
          this.diagnostic("web-crash-limit");
          this.rejectFirst(new WebSupervisorError("web-crash-limit"));
          return;
        }
        const delay =
          (this.ctx.options.retryDelays ?? [1000, 2000, 4000])[
            this.failures.length
          ] ?? 4000;
        this.failures.push(now);
        this.diagnostic("web-crash-backoff");
        await sleep(delay);
        if (
          launchEpoch === this.reopenEpoch &&
          !this.portalStopping &&
          !this.gracefulStopping &&
          !this.failed
        ) {
          this.launch(false, null);
        }
      });
    });

    const start: WebWorkerStart = {
      command: "start",
      version: 1,
      generation,
      runtime_id: runtimeId,
      parent_pid: process.pid,
      account_id: this.accountId,
      role: this.role,
      library_home: this.libraryHome,
      system_home: this.ctx.systemHome,
      socket_path: this.socketPath,
      portal_host: this.ctx.portal.host,
      portal_port: this.ctx.portal.port,
      portal_origin: this.ctx.portal.origin,
      startup_permit: startupPermit,
      target_binding_revision: target,
      handoff: handoffBootstrap,
      apply_state: this.state,
    };
    this.post(worker, start);
  }

  private cancelStartupAndPending() {
    this.backingOff = false;
    this.applyCancelled = true;
    this.autoUpgrade?.abort.abort();
    this.clearStartupTimer();
    this.cancelPending();
    this.settleStartupWaiter(null);
  }

  private handleStartupFailed(
    worker: ChildProcess,
    generation: number,
    launchEpoch: number,
    handoff: boolean,
    target: string | null,
    message: Record<string, unknown>,
  ): boolean {
    this.clearStartupTimer();
    if (this.child === worker) this.child = undefined;
    const isActive = () =>
      launchEpoch === this.reopenEpoch &&
      !this.portalStopping &&
      !this.gracefulStopping;
    const upgrade = handleWorkerStartupFailure({
      accountId: this.accountId,
      generation,
      systemHome: this.ctx.systemHome,
      libraryHome: this.libraryHome,
      message,
      canAutoUpgrade: isActive() && !this.autoUpgradeAttempted,
      isActive,
      waitForExit: () => this.waitForChildExit(worker, 2000),
      onRestart: () => this.launch(handoff, target),
      onTerminalFailure: (f) => {
        if (launchEpoch === this.reopenEpoch) {
          this.failed = true;
          this.failureCode = f.code;
          this.failureReason = f.reason;
          void this.releaseLocks();
        }
        this.diagnostic(f.diagCode, undefined, undefined, undefined, {
          failure_code: f.code,
          reason: f.reason,
        });
        this.settleStartupWaiter(null);
        this.rejectFirst(
          f.keyFile
            ? new WebKeyFileError(f.keyFile, f.reason)
            : f.addition
              ? new CatalogSchemaError(f.code, undefined, f.addition)
              : new WebSupervisorError(f.code, f.reason),
        );
      },
    });
    if (!upgrade) return false;
    this.autoUpgradeAttempted = true;
    this.autoUpgrade = upgrade;
    void upgrade.run.finally(() => {
      if (this.autoUpgrade === upgrade) this.autoUpgrade = null;
    });
    return true;
  }

  /** Gracefully stop a single library (idle close, capacity eviction, stale config, or disable). */
  async stopGracefully(reason: string): Promise<void> {
    if (this.portalStopping) return this.stop(false);
    if (this.closingRun) return this.closingRun;
    if (!this.child && !this.backingOff && !this.startupWaiter) {
      this.ready = undefined;
      this.configStale = false;
      return;
    }
    this.closingRun = (async () => {
      this.gracefulStopping = true;
      this.configStale = false;
      this.cancelStartupAndPending();
      this.diagnostic(reason);
      const worker = this.child;
      if (worker) {
        this.post(worker, {
          command: "stop",
          version: 1,
          generation: this.generation,
        });
      }
      await this.waitForChildExit(
        worker,
        this.ctx.options.stopTimeoutMs ?? 5000,
      );
      await this.autoUpgrade?.run;
      await this.applyRun;
      await this.releaseLocks();
      this.ready = undefined;
      this.child = undefined;
      this.hasBeenReady = false;
      this.autoUpgradeAttempted = false;
      this.gracefulStopping = false;
    })().finally(() => {
      this.closingRun = undefined;
    });
    return this.closingRun;
  }

  waitClosing(): Promise<void> {
    return this.closingRun ?? Promise.resolve();
  }

  reopen(): void {
    const wasBackingOff = this.backingOff;
    this.reopenEpoch++;
    this.failed = false;
    this.failureCode = null;
    this.failureReason = null;
    this.backingOff = false;
    this.autoUpgradeAttempted = false;
    this.failures.length = 0;
    if (!this.isOpen && !this.startupWaiter) this.child = undefined;
    if (this.alwaysOn && !this.isOpen && !this.child && !this.portalStopping) {
      this.launch(false, null);
    } else if (wasBackingOff && !this.child) {
      this.settleStartupWaiter(null);
    }
  }

  /**
   * Someone asks for a library that did not start: what stopped it may be over.
   * One that crashed too often stays down until it is reopened.
   */
  startAgain(): void {
    if (
      !this.failed ||
      this.child ||
      this.failureCode === "web-crash-limit" ||
      Date.now() - this.launchedAt < START_AGAIN_MS
    )
      return;
    const upgraded = this.autoUpgradeAttempted;
    this.reopen();
    this.autoUpgradeAttempted = upgraded;
  }

  async stop(protocolFailed = false): Promise<void> {
    const worker = this.child;
    if (!this.portalStopping) {
      this.portalStopping = true;
      this.gracefulStopping = true;
      this.cancelStartupAndPending();
      this.update({
        state: protocolFailed ? "failed" : "stopping",
        can_cancel: false,
        ...(protocolFailed
          ? {
              problem: {
                display: "error",
                technical_details: sourceDetails(
                  "web-ipc-disconnected",
                  "apply",
                ),
              },
            }
          : {}),
      });
      if (worker) {
        this.post(worker, {
          command: "stop",
          version: 1,
          generation: this.generation,
        });
      }
    }
    this.rejectFirst(new WebSupervisorError("web-stopped-before-ready"));
    await this.closingRun;
    await this.waitForChildExit(
      worker ?? this.child,
      this.ctx.options.stopTimeoutMs ??
        (protocolFailed || this.failed ? 2000 : 5000),
    );
    await this.autoUpgrade?.run;
    await this.applyRun;
    await this.releaseLocks();
  }
}

/**
 * Foreground portal parent (ADR 0081, technical spec 10 §§1–8).
 * Owns the sole external TCP listener, accounts.sqlite, authentication/sessions,
 * account management, streaming proxy, and a Map of per-account library workers
 * with on-demand start, idle close, open-library capacity cap, and stale-config recycle.
 */
export async function startWebSupervisor(
  options: WebSupervisorOptions,
): Promise<WebSupervisor> {
  validateWorkbenchAccess(options.access);
  delete process.env.SCIRETRIEVER_WEB_PASSWORD;

  const systemHome = resolve(options.home),
    fileLog = installServerFileLog(systemHome, { role: "supervisor" }),
    host = options.access.host ?? "0.0.0.0",
    idleTimeoutMs = options.idleTimeoutMs ?? LIBRARY_IDLE_TIMEOUT_MS,
    maxOpenLibraries = options.maxOpenLibraries ?? MAX_OPEN_MEMBER_LIBRARIES,
    idleCheckIntervalMs =
      options.idleCheckIntervalMs ??
      Math.min(60_000, Math.max(50, Math.floor(idleTimeoutMs / 2)));
  const entry =
    options.workerEntry ??
    fileURLToPath(
      new URL(
        import.meta.url.endsWith(".ts")
          ? "../../dist/cli/web-worker.js"
          : "./web-worker.js",
        import.meta.url,
      ),
    );
  const getNow = options.now ?? (() => new Date());
  let lastSystemConfigError: PortalSystemConfigErrorInfo | null = null,
    lastValidSystemConfig: OrdinaryConfiguration | undefined;

  async function readSystemConfiguration(
    operation: string,
  ): Promise<OrdinaryConfiguration> {
    try {
      const config = await loadConfiguration(systemHome);
      lastSystemConfigError = null;
      lastValidSystemConfig = config;
      return config;
    } catch (error: unknown) {
      const reason =
        error instanceof Error && error.message
          ? error.message
          : "system configuration could not be read";
      lastSystemConfigError = {
        code: "system-configuration-invalid",
        reason,
        at: getNow().toISOString(),
      };
      log.error("system-config-read-failed", {
        operation,
        code: "system-configuration-invalid",
        reason,
      });
      throw new PortalSystemConfigurationError(reason, { cause: error });
    }
  }

  const readEffectiveDataRoot = async (operation: string): Promise<string> =>
    resolveAccountsDataRoot(
      await readSystemConfiguration(operation),
      systemHome,
    );

  const accountLock = await acquireHomeLock(systemHome);
  let resolvedKey!: Awaited<ReturnType<typeof resolveWebKeyFile>>,
    resources!: PortalResourceCoordinator,
    store!: Awaited<ReturnType<typeof openLockedAccountStore>>["store"],
    libraryStats!: LibraryStatsService;
  try {
    resolvedKey = await resolveWebKeyFile(systemHome, options.access.password);
    const keySource =
      options.access.password !== undefined
        ? ("configured-password" as const)
        : resolvedKey.generated
          ? ("generated" as const)
          : ("web-key-file" as const);
    const startupConfig = await readSystemConfiguration("startup").catch(
      (error: unknown) => {
        if (error instanceof PortalSystemConfigurationError)
          throw new WebSupervisorError("configuration-invalid", error.reason);
        throw error;
      },
    );
    resources = new PortalResourceCoordinator({
      limits: {
        model: startupConfig.accounts.model_concurrency,
        parsing: startupConfig.accounts.parsing_concurrency,
        browser: startupConfig.accounts.browser_sessions,
      },
      ...(options.networkClock ? { networkClock: options.networkClock } : {}),
    });
    const startupDataRoot = resolveAccountsDataRoot(startupConfig, systemHome);
    const fsCheck = await checkDataRootFilesystem(
      startupDataRoot,
      options.readMountInfo ? { readMountInfo: options.readMountInfo } : {},
    );
    if (!fsCheck.supported)
      log.warn(
        `Member library data_root ${startupDataRoot} is on an unsupported filesystem (${fsCheck.reason}); member creation will be rejected`,
      );
    const opts = {
      initialKey: resolvedKey.key,
      keySource,
      ...(options.beforeMigrationCommit
        ? { beforeMigrationCommit: options.beforeMigrationCommit }
        : {}),
    };
    store = (await openLockedAccountStore(systemHome, opts, accountLock)).store;
    libraryStats = await LibraryStatsService.open({
      home: systemHome,
      now: getNow,
      ...(options.diskMeasureIntervalMs !== undefined && {
        minIntervalMs: options.diskMeasureIntervalMs,
      }),
      ...(options.diskMeasureBatchSize !== undefined && {
        batchSize: options.diskMeasureBatchSize,
      }),
      resolveRoots: async (accountId) => {
        const account = store.findAccountById(accountId);
        if (!account) return null;
        try {
          const fresh = await readSystemConfiguration("library-disk-roots");
          return resolveAccountDiskRoots(account, systemHome, fresh);
        } catch (error: unknown) {
          if (error instanceof PortalSystemConfigurationError) return null;
          throw error;
        }
      },
    });
  } catch (error) {
    resources?.close();
    store?.close();
    fileLog.close();
    await accountLock.release().catch(() => undefined);
    throw error;
  }

  async function refreshResourceLimits(): Promise<boolean> {
    try {
      const fresh = await readSystemConfiguration("refresh-resource-limits");
      resources.updateLimits({
        model: fresh.accounts.model_concurrency,
        parsing: fresh.accounts.parsing_concurrency,
        browser: fresh.accounts.browser_sessions,
      });
      return true;
    } catch (error: unknown) {
      if (error instanceof PortalSystemConfigurationError) return false;
      throw error;
    }
  }

  const systemConfigOwner = new TypeScriptConfigurationOwner(systemHome);

  async function buildDataRootInfo(path: string): Promise<AccountsDataRoot> {
    const [fsCheck, space] = await Promise.all([
      checkDataRootFilesystem(
        path,
        options.readMountInfo ? { readMountInfo: options.readMountInfo } : {},
      ),
      readDataRootDiskSpace(path),
    ]);
    return {
      path,
      total_bytes: space.total_bytes,
      free_bytes: space.free_bytes,
      supported: fsCheck.supported,
    };
  }

  let portal: PortalHttpServer | undefined;
  const libraries = new Map<string, ManagedLibraryProcess>();
  /** Portal-owned mapping from account_id to its resolved Unix socket path (handles short-hash fallback). */
  const socketPathsByAccount = new Map<string, string>();
  let adminAccountId = "";
  let stopping = false;
  let storeClosed = false;
  let stopPromise: Promise<void> | undefined;
  let protocolFailed = false;
  let idleSweepTimer: ReturnType<typeof setInterval> | undefined;
  let monthCheckTimer: ReturnType<typeof setInterval> | undefined;
  let diskStatsTimer: ReturnType<typeof setInterval> | undefined;
  let sweepRunning = false;
  let admissionTail: Promise<void> = Promise.resolve();
  let quotaTail: Promise<void> = Promise.resolve();
  const monthCheckIntervalMs =
    options.monthCheckIntervalMs ?? QUOTA_MONTH_CHECK_INTERVAL_MS;
  const diskStatsCheckIntervalMs =
    options.diskStatsCheckIntervalMs ?? LIBRARY_DISK_SWEEP_INTERVAL_MS;
  let lastSeenMonth = localYearMonth(getNow());
  let resolveStopped!: (code: number) => void;
  const stopped = new Promise<number>((done) => {
    resolveStopped = done;
  });

  /** Serialize quota checks and usage writes so FIFO IPC ordering never interleaves across async config reads. */
  function withQuotaLock<T>(action: () => Promise<T>): Promise<T> {
    const run = quotaTail.then(action, action);
    quotaTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function detectAccountServiceSummary(
    account: AccountRecord,
    systemConfig: OrdinaryConfiguration,
  ): Promise<{
    readonly services: ConfigurationServicesSource;
    readonly assignments?: readonly ModelAssignmentEntry[];
    readonly parsing?: ParsingAssignmentState;
  }> {
    if (
      account.role === "admin" ||
      resolve(account.library_home) === systemHome
    ) {
      return { services: { parsing: "system", agents: "system" } };
    }
    try {
      const { layer } = await readAccountLayerConfig(account.library_home);
      const plan = resolveAccountServiceAssignments(systemConfig, layer);
      return {
        services: plan.services,
        assignments: plan.assignments,
        parsing: plan.parsing,
      };
    } catch {
      return { services: { parsing: "system", agents: "system" } };
    }
  }

  async function notifyQuotaAvailableForAccount(
    accountId: string,
    categories: readonly AccountQuotaCategory[],
  ): Promise<void> {
    if (stopping) return;
    const lib = libraries.get(accountId);
    if (!lib || !lib.isOpen) return;
    let fresh: OrdinaryConfiguration;
    try {
      fresh = await readSystemConfiguration("quota-notify");
    } catch (error: unknown) {
      if (error instanceof PortalSystemConfigurationError) return;
      throw error;
    }
    const month = localYearMonth(getNow());
    const defaults = {
      agents: fresh.accounts.default_agents_quota,
      parsing: fresh.accounts.default_parsing_quota,
    };
    for (const category of categories) {
      const check = store.checkQuota(
        accountId,
        month,
        category,
        defaults[category],
      );
      if (check.allowed) {
        lib.tell("quota-available", { category });
      }
    }
  }

  async function checkMonthRollover(): Promise<void> {
    if (stopping) return;
    const currentMonth = localYearMonth(getNow());
    if (currentMonth === lastSeenMonth) return;
    let fresh: OrdinaryConfiguration;
    try {
      fresh = await readSystemConfiguration("month-rollover");
    } catch (error: unknown) {
      if (error instanceof PortalSystemConfigurationError) return;
      throw error;
    }
    lastSeenMonth = currentMonth;
    const defaults = {
      agents: fresh.accounts.default_agents_quota,
      parsing: fresh.accounts.default_parsing_quota,
    };
    for (const lib of libraries.values()) {
      if (!lib.isOpen) continue;
      for (const category of ACCOUNT_QUOTA_CATEGORIES) {
        const check = store.checkQuota(
          lib.accountId,
          currentMonth,
          category,
          defaults[category],
        );
        if (check.allowed) {
          lib.tell("quota-available", { category });
        }
      }
    }
  }

  async function handleQuotaCheck(
    accountId: string,
    category: QuotaCategory,
  ): Promise<PortalQuotaCheckResult> {
    return withQuotaLock(async () => {
      if (stopping || storeClosed) return { allowed: false, used: 0, limit: 0 };
      let fresh: OrdinaryConfiguration;
      try {
        fresh = await readSystemConfiguration("quota-check");
      } catch (error: unknown) {
        if (error instanceof PortalSystemConfigurationError) {
          return {
            allowed: false,
            used: 0,
            limit: 0,
            reason: error.code,
          };
        }
        throw error;
      }
      const month = localYearMonth(getNow());
      const defaultLimit =
        category === "agents"
          ? fresh.accounts.default_agents_quota
          : fresh.accounts.default_parsing_quota;
      return store.checkQuota(accountId, month, category, defaultLimit);
    });
  }

  async function handleUsageReport(
    accountId: string,
    report: PortalUsageReport,
  ): Promise<void> {
    await withQuotaLock(async () => {
      if (storeClosed) return;
      const now = getNow();
      const month = localYearMonth(now);
      const at = now.toISOString();
      if (report.category === "agents") {
        let fresh: OrdinaryConfiguration;
        try {
          fresh = await readSystemConfiguration("usage-report");
        } catch (error: unknown) {
          if (
            error instanceof PortalSystemConfigurationError &&
            lastValidSystemConfig
          ) {
            fresh = lastValidSystemConfig;
          } else {
            throw error;
          }
        }
        const weight = fresh.accounts.model_weights[report.model_ref] ?? 1;
        const amount = computeAgentsUsageAmount(
          report.input_tokens,
          report.output_tokens,
          weight,
        );
        store.recordUsage({
          accountId,
          month,
          at,
          category: "agents",
          amount,
          jobId: report.job_id ?? null,
          literatureId: report.literature_id ?? null,
          step: report.step ?? null,
          modelRef: report.model_ref,
          inputTokens: Math.max(0, Math.trunc(report.input_tokens)),
          outputTokens: Math.max(0, Math.trunc(report.output_tokens)),
        });
      } else {
        const pages = Math.max(0, Math.trunc(report.pages));
        store.recordUsage({
          accountId,
          month,
          at,
          category: "parsing",
          amount: pages,
          jobId: report.job_id ?? null,
          literatureId: report.literature_id ?? null,
          step: report.step ?? null,
          pages,
        });
      }
    });
  }

  /** Serialize capacity checks and member launch initiation so concurrent requests never breach the cap. */
  function withAdmissionLock<T>(action: () => Promise<T>): Promise<T> {
    const run = admissionTail.then(action, action);
    admissionTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function resolveSocketPathForAccount(
    accountId: string,
  ): Promise<string> {
    const cached = socketPathsByAccount.get(accountId);
    if (cached) return cached;
    try {
      const resolved = await resolveAccountSocketPath(
        systemHome,
        accountId,
        options.runtimeEnv,
      );
      socketPathsByAccount.set(accountId, resolved.socketPath);
      return resolved.socketPath;
    } catch (error: unknown) {
      if (error instanceof PortalSocketDirError) {
        throw new WebSupervisorError(error.code, error.reason);
      }
      throw error;
    }
  }

  function getOrCreateLibrary(
    account: {
      readonly account_id: string;
      readonly role: AccountRole;
      readonly library_home: string;
    },
    socketPath: string,
  ): ManagedLibraryProcess {
    async function refreshAllOpenQuotas(): Promise<void> {
      if (!(await refreshResourceLimits())) return;
      for (const openLib of libraries.values()) {
        if (openLib.isOpen)
          await notifyQuotaAvailableForAccount(
            openLib.accountId,
            ACCOUNT_QUOTA_CATEGORIES,
          );
      }
    }
    let lib = libraries.get(account.account_id);
    if (!lib) {
      const alwaysOn =
        account.account_id === adminAccountId && account.role === "admin";
      lib = new ManagedLibraryProcess({
        accountId: account.account_id,
        role: account.role,
        alwaysOn,
        libraryHome: account.library_home,
        systemHome,
        socketPath,
        entry,
        portal: portal!,
        resources,
        keyFile: resolvedKey.keyFile,
        options,
        onOperatorStop: () => void stop(),
        onProtocolFailure: () => {
          protocolFailed = true;
          void stop();
        },
        onQuotaCheck: handleQuotaCheck,
        onUsageReport: handleUsageReport,
        askWriting: askingWriting(writing, store),
        onLibraryStats: (accountId, literatures) => {
          void libraryStats.recordLiteratures(accountId, literatures);
        },
        ...(alwaysOn
          ? {
              onAdminHandoffApplied: () => {
                void refreshAllOpenQuotas();
                markNonAdminLibrariesStale();
              },
            }
          : {}),
        ...(account.role === "admin"
          ? {
              onAdminConfigPublished: async (sections: readonly string[]) => {
                // Its own save it applies by itself; another's it hears of here.
                if (!alwaysOn) libraries.get(adminAccountId)?.tell("saved");
                if (sections.includes("accounts")) await refreshAllOpenQuotas();
                const isOther = (o: ManagedLibraryProcess) =>
                  !o.alwaysOn && o.accountId !== account.account_id;
                for (const o of libraries.values())
                  if (isOther(o) && o.failed) o.reopen();
                const staleKeys = [
                  "models",
                  "parsing",
                  "providers",
                  "defaults",
                  "analyze",
                  "proofread",
                  "tags",
                  "credentials",
                ];
                if (sections.some((s) => staleKeys.includes(s))) {
                  const recycles: Promise<boolean>[] = [];
                  for (const o of libraries.values()) {
                    if (isOther(o) && (o.isOpen || o.isStarting)) {
                      o.configStale = true;
                      recycles.push(recycleIfIdle(o, "web-config-stale-close"));
                    }
                  }
                  await Promise.allSettled(recycles);
                }
              },
            }
          : {}),
      });
      libraries.set(account.account_id, lib);
    }
    return lib;
  }

  function markNonAdminLibrariesStale(): void {
    for (const lib of libraries.values()) {
      if (lib.alwaysOn) continue;
      if (lib.failed) {
        lib.reopen();
        continue;
      }
      if (lib.isOpen || lib.isStarting) {
        lib.configStale = true;
        void recycleIfIdle(lib, "web-config-stale-close");
      }
    }
  }

  async function recycleIfIdle(
    lib: ManagedLibraryProcess,
    reason: string,
  ): Promise<boolean> {
    if (stopping || lib.alwaysOn || !lib.isOpen) return false;
    const busy = await lib.queryBusy();
    if (busy || stopping) return false;
    // Re-check condition after async busy probe so a just-received request isn't evicted.
    if (
      reason === "web-idle-close" &&
      !lib.configStale &&
      Date.now() - lib.lastRequestedAt < idleTimeoutMs
    ) {
      return false;
    }
    await lib.stopGracefully(reason);
    return true;
  }

  async function runIdleAndStaleSweep(): Promise<void> {
    if (stopping || sweepRunning) return;
    sweepRunning = true;
    try {
      const now = Date.now();
      for (const lib of [...libraries.values()]) {
        if (stopping) break;
        if (lib.alwaysOn || !lib.isOpen) continue;
        if (lib.configStale) {
          await recycleIfIdle(lib, "web-config-stale-close");
        } else if (now - lib.lastRequestedAt >= idleTimeoutMs) {
          await recycleIfIdle(lib, "web-idle-close");
        }
      }
    } finally {
      sweepRunning = false;
    }
  }

  async function ensureLibrarySocket(
    accountId: string,
    signal?: AbortSignal,
    resolveOptions?: { readonly afterConnectError?: boolean },
  ): Promise<PortalLibraryResolution> {
    const waitTimeoutMs = options.libraryReadyWaitMs ?? LIBRARY_READY_WAIT_MS;
    const isActive = () => {
      const account = store.findAccountById(accountId);
      return Boolean(account && account.status === "active");
    };
    libraries.get(accountId)?.startAgain();
    return waitForLibrarySocket({
      waitTimeoutMs,
      ...(signal ? { signal } : {}),
      ...(resolveOptions?.afterConnectError ? { afterConnectError: true } : {}),
      isStopping: () => stopping,
      isAccountActive: isActive,
      getLibrary: () => libraries.get(accountId),
      admitAndStart: () =>
        withAdmissionLock(async (): Promise<LibraryAdmissionStepResult> => {
          if (stopping) return { kind: "error", code: "library-unavailable" };
          const freshAccount = store.findAccountById(accountId);
          if (!freshAccount || freshAccount.status !== "active") {
            return { kind: "error", code: "library-unavailable" };
          }
          let socketPath: string;
          try {
            socketPath = await resolveSocketPathForAccount(
              freshAccount.account_id,
            );
          } catch (error: unknown) {
            log.error("member-socket-dir-invalid", {
              account_id: freshAccount.account_id,
              code:
                error instanceof WebSupervisorError
                  ? error.code
                  : "socket-dir-invalid",
              reason:
                error instanceof WebSupervisorError
                  ? error.reason
                  : error instanceof Error
                    ? error.message
                    : "socket directory invalid",
            });
            return { kind: "error", code: "library-unavailable" };
          }
          const lib = getOrCreateLibrary(freshAccount, socketPath);
          if (lib.isClosing) return { kind: "retry" };
          if (lib.failed) return { kind: "error", code: "library-unavailable" };
          if (lib.isOpen) {
            lib.touch();
            return { kind: "ready", socketPath: lib.socketPath };
          }
          if (lib.startupWaiter) {
            return { kind: "wait", promise: lib.startupWaiter };
          }
          if (lib.alwaysOn) {
            return { kind: "error", code: "library-unavailable" };
          }
          const activeNonAdmin = [...libraries.values()].filter(
            (item) => !item.alwaysOn && item.isActiveSlot,
          );
          if (activeNonAdmin.length >= maxOpenLibraries) {
            const candidates = activeNonAdmin
              .filter((item) => item.isOpen)
              .sort((a, b) => a.lastRequestedAt - b.lastRequestedAt);
            let evicted = false;
            for (const candidate of candidates) {
              if (!(await candidate.queryBusy())) {
                await candidate.stopGracefully("web-capacity-evict");
                evicted = true;
                break;
              }
            }
            if (!evicted) return { kind: "error", code: "library-capacity" };
          }
          lib.launch(false, null);
          return lib.startupWaiter
            ? { kind: "wait", promise: lib.startupWaiter }
            : { kind: "error", code: "library-unavailable" };
        }),
    });
  }

  const writing = new WritingProcess(
    systemHome,
    () => resolveSocketPathForAccount("writing"),
    options.writing,
  );

  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      for (const timer of [idleSweepTimer, monthCheckTimer, diskStatsTimer])
        if (timer) clearInterval(timer);
      // Spec §3.4: stop accepting new requests first, then close all library workers in parallel.
      await portal?.stopAccepting().catch(() => undefined);
      await writing.stop();
      await Promise.allSettled(
        [...libraries.values()].map((lib) => lib.stop(protocolFailed)),
      );
      await drainTail(() => quotaTail, options.usageDrainTimeoutMs ?? 5000);
      resources.close();
      await libraryStats.close().catch(() => undefined);
      await portal?.close().catch(() => undefined);
      storeClosed = true;
      try {
        store.close();
      } catch {
        /* Store already closed. */
      }
      await accountLock.release().catch(() => undefined);
      fileLog.close();
      resolveStopped(protocolFailed ? 1 : 0);
    })();
    return stopPromise;
  }

  const abort = () => void stop();
  options.signal?.addEventListener("abort", abort, { once: true });

  try {
    const admin = store.findAdminAccount();
    if (!admin) throw new WebSupervisorError("admin-account-missing");
    adminAccountId = admin.account_id;

    // Resolve and validate the private socket path before binding the external TCP port.
    const adminSocketPath = await resolveSocketPathForAccount(admin.account_id);
    const defaultAuthBase = new URL(
      import.meta.url.endsWith(".ts") ? "../../dist/web/" : "../web/",
      import.meta.url,
    );
    const authAssets =
      options.authAssets ?? (await loadAuthAssets(defaultAuthBase));

    // 2. Listen on the external TCP host:port (portal owns the sole external port).
    portal = await startPortalHttp({
      home: systemHome,
      host,
      port: options.port,
      store,
      adminKey: resolvedKey.key,
      adminKeyFile: resolvedKey.keyFile,
      authAssets,
      resolveLibrarySocket: ensureLibrarySocket,
      writing,
      isLibraryRestarting: (accountId) => {
        const lib = libraries.get(accountId);
        return Boolean(
          !stopping && lib && !lib.failed && (lib.isStarting || lib.isClosing),
        );
      },
      verifyClient: async (accountId, sessionId, clientId, csrf) => {
        const lib = libraries.get(accountId);
        if (!lib) return { ok: false, reason: "library-unavailable" };
        if (!lib.isOpen && (lib.isStarting || lib.isClosing)) {
          const waited = await ensureLibrarySocket(accountId);
          if (!waited.ok) {
            return waited.code === "library-restarting"
              ? {
                  ok: false,
                  reason: "library-restarting",
                  ...(waited.retry_after !== undefined
                    ? { retry_after: waited.retry_after }
                    : {}),
                }
              : { ok: false, reason: "library-unavailable" };
          }
        }
        return lib.verifyClient(sessionId, clientId, csrf);
      },
      onSessionRevoked: (accountId, sessionId) => {
        libraries.get(accountId)?.tell("session-revoked", {
          session_id: sessionId,
        });
      },
      getAccountUsage: async (accountId) => {
        const account = store.findAccountById(accountId);
        if (!account) return null;
        const fresh = await readSystemConfiguration("account-usage");
        const serviceSummary = await detectAccountServiceSummary(
          account,
          fresh,
        );
        const month = localYearMonth(getNow());
        const summary = store.getUsageSummary(accountId, month, {
          agents: fresh.accounts.default_agents_quota,
          parsing: fresh.accounts.default_parsing_quota,
        });
        return {
          ...summary,
          services: serviceSummary.services,
          ...(serviceSummary.assignments
            ? { assignments: serviceSummary.assignments }
            : {}),
          ...(serviceSummary.parsing
            ? { parsing: serviceSummary.parsing }
            : {}),
        };
      },
      onQuotaChanged: async (accountId, categories) => {
        await notifyQuotaAvailableForAccount(accountId, categories);
      },
      now: getNow,
      accounts: {
        getLibraryStatus: async (accountId) => {
          const lib = libraries.get(accountId);
          if (!lib) return { open: false, busy: false, failed: false };
          return lib.status();
        },
        getLibraryStats: (accountId) => libraryStats.getStats(accountId),
        scheduleAllLibraryStats: (accountIds) => {
          libraryStats.scheduleAllDue(accountIds);
        },
        requestDiskMeasure: (accountId) =>
          libraryStats.requestMeasure(accountId),
        getDataRoot: async () =>
          buildDataRootInfo(await readEffectiveDataRoot("data-root-read")),
        setDataRoot: async (rawPath: string) => {
          const validated = await validateAndPrepareDataRoot(rawPath, {
            ...(options.readMountInfo
              ? { readMountInfo: options.readMountInfo }
              : {}),
          });
          if (!validated.ok) return validated;
          const previousPath = await readEffectiveDataRoot("data-root-update");
          const published = await systemConfigOwner.publishAccountsDataRoot(
            validated.path,
          );
          const dataRoot = await buildDataRootInfo(validated.path);
          return {
            ok: true as const,
            changed: published.changed,
            previousPath,
            dataRoot,
          };
        },
        prepareNewMemberLibrary: async (accountId) => {
          const dataRoot = await readEffectiveDataRoot("member-create");
          const fsCheck = await checkDataRootFilesystem(dataRoot, {
            ...(options.readMountInfo
              ? { readMountInfo: options.readMountInfo }
              : {}),
          });
          if (!fsCheck.supported) {
            return { ok: false, code: "accounts-data-root-unsupported" };
          }
          await mkdir(dataRoot, { recursive: true, mode: 0o700 });
          const libraryHome = join(dataRoot, accountId);
          await mkdir(libraryHome, { recursive: true, mode: 0o700 });
          await mkdir(join(libraryHome, ".sciretriever"), {
            recursive: true,
            mode: 0o700,
          });
          return { ok: true, libraryHome };
        },
        cleanupFailedLibraryDir: async (libraryHome) => {
          await rm(libraryHome, { recursive: true, force: true }).catch(
            () => undefined,
          );
        },
        closeLibraryNow: async (accountId, closeOpts) => {
          const lib = libraries.get(accountId);
          const active = Boolean(lib && (lib.isOpen || lib.isStarting));
          await lib?.stopGracefully(
            closeOpts?.reason ?? "web-account-disabled",
          );
          if (closeOpts?.drop) {
            libraries.delete(accountId);
            socketPathsByAccount.delete(accountId);
          }
          return active;
        },
        removeLibraryStats: (id) => libraryStats.removeAccount(id),
        reopenLibrary: async (accountId) => {
          const lib = libraries.get(accountId);
          if (!lib) return { open: false, busy: false, failed: false };
          lib.reopen();
          return lib.status();
        },
        resetAccountServices: async (
          accountId: string,
          category: AccountServiceResetScope,
        ) => {
          const account = store.findAccountById(accountId);
          if (!account) {
            return { ok: false as const, code: "account-not-found" as const };
          }
          if (resolve(account.library_home) === systemHome) {
            return {
              ok: false as const,
              code: "system-library-not-resettable" as const,
            };
          }
          const existing = libraries.get(accountId);
          if (existing) {
            await existing.stopGracefully("web-account-service-reset");
          }
          await resetAccountServiceFilesOnDisk(account.library_home, category, {
            systemHome,
          });
          existing?.reopen();
          if (account.status === "active") {
            await ensureLibrarySocket(accountId);
          }
          const refreshed = libraries.get(accountId);
          const library = refreshed
            ? await refreshed.status()
            : { open: false, busy: false, failed: false };
          return { ok: true as const, library };
        },
      },
    });

    // 3. Start the always-on admin library process on its private Unix socket.
    const adminLibrary = getOrCreateLibrary(admin, adminSocketPath);
    adminLibrary.launch(false, null);

    await adminLibrary.firstReady;
    if (options.signal?.aborted) await stop();

    idleSweepTimer = setInterval(() => {
      void runIdleAndStaleSweep();
    }, idleCheckIntervalMs);
    idleSweepTimer.unref();

    monthCheckTimer = setInterval(() => {
      void checkMonthRollover().catch(() => undefined);
    }, monthCheckIntervalMs);
    monthCheckTimer.unref();

    libraryStats.scheduleAllDue(store.listAccounts().map((a) => a.account_id));
    diskStatsTimer = setInterval(() => {
      if (stopping) return;
      libraryStats.scheduleAllDue(
        store.listAccounts().map((a) => a.account_id),
      );
    }, diskStatsCheckIntervalMs);
    diskStatsTimer.unref();

    return {
      get ready() {
        return adminLibrary.ready!;
      },
      get state() {
        return adminLibrary.state;
      },
      accountId: admin.account_id,
      socketPath: adminLibrary.socketPath,
      get systemConfigError() {
        return lastSystemConfigError;
      },
      stopped: stopped.finally(() =>
        options.signal?.removeEventListener("abort", abort),
      ),
      close: stop,
    };
  } catch (error) {
    const failureCode =
      error instanceof WebSupervisorError ||
      error instanceof WebKeyFileError ||
      error instanceof CatalogSchemaError
        ? error.code
        : "web-startup-failed";
    const failureReason =
      error instanceof WebSupervisorError || error instanceof WebKeyFileError
        ? error.reason
        : error instanceof CatalogSchemaError
          ? error.reason
          : error instanceof Error
            ? error.message
            : undefined;
    log.error("portal-startup-failed", {
      code: failureCode,
      ...(failureReason ? { reason: failureReason } : {}),
    });
    protocolFailed = true;
    await stop();
    options.signal?.removeEventListener("abort", abort);
    throw error;
  }
}
