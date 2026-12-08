import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  RestartAdmission,
  RestartAdmissionError,
} from "../application/restart-admission.js";
import type {
  ConfigurationApplyRequest,
  ConfigurationApplyState,
} from "@sciretriever/contracts";
import { parseConfigurationApplyState } from "@sciretriever/contracts";
import { unmanagedApply, sourceDetails } from "../configuration/sources.js";
import { CatalogSchemaError } from "../storage/sqlite/schema-path.js";
import {
  validateWorkbenchAccess,
  type WorkbenchAccessOptions,
} from "../workbench/access.js";
import {
  AccountStore,
  accountSocketPath,
  portalRunDir,
  type AccountRole,
} from "../workbench/account-store.js";
import { loadAuthAssets } from "../workbench/assets.js";
import type { WorkbenchStaticAsset } from "../workbench/http.js";
import {
  startPortalHttp,
  type PortalClientVerification,
  type PortalHttpServer,
} from "../workbench/portal-http.js";
import { resolveWebKeyFile, WebKeyFileError } from "../workbench/web-key.js";

export const WEB_LIFECYCLE_PROTOCOL = 1;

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
    exit_code?: number | null;
    signal?: string | null;
  }) => void;
  /** Internal package/isolated-process seam; the public CLI never accepts a worker path. */
  readonly workerEntry?: string;
  /** Optional auth page static assets override (defaults to bundled frontend assets). */
  readonly authAssets?: ReadonlyMap<string, WorkbenchStaticAsset>;
  /** Internal test seam: hook inside the initial admin migration transaction before COMMIT. */
  readonly beforeMigrationCommit?: (db: DatabaseSync) => void;
  readonly retryDelays?: readonly number[];
  readonly pollMs?: number;
  readonly closeWarningMs?: number;
  readonly startupTimeoutMs?: number;
}

interface Inspector {
  blockers: ConfigurationApplyState["blockers"];
  binding_revision: string;
  catalog: string;
  external_busy?: boolean;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export class WebSupervisorError extends Error {
  constructor(readonly code: string) {
    super("web supervisor failed");
  }
}

export interface WebSupervisor {
  readonly ready: WorkerReady;
  readonly state: ConfigurationApplyState;
  readonly accountId: string;
  readonly socketPath: string;
  readonly stopped: Promise<number>;
  close(): Promise<void>;
}

interface ManagedLibraryContext {
  readonly accountId: string;
  readonly role: AccountRole;
  readonly libraryHome: string;
  readonly systemHome: string;
  readonly socketPath: string;
  readonly entry: string;
  readonly portal: PortalHttpServer;
  readonly keyFile: string;
  readonly options: WebSupervisorOptions;
  readonly onOperatorStop: () => void;
  readonly onProtocolFailure: () => void;
}

/**
 * Per-account supervised library process controller.
 * Managed in a Map by account_id inside the portal parent (spec §§3.2, 3.4, 3.5).
 */
class ManagedLibraryProcess {
  readonly accountId: string;
  readonly role: AccountRole;
  readonly libraryHome: string;
  readonly socketPath: string;

  child: ChildProcess | undefined;
  ready: WorkerReady | undefined;
  generation = 0;
  failed = false;
  state: ConfigurationApplyState = {
    ...unmanagedApply(),
    managed: true,
    state: "starting",
  };

  private stopping = false;
  private backingOff = false;
  private committed = false;
  private apply: ConfigurationApplyRequest | undefined;
  private applyCancelled = false;
  private applyRun: Promise<void> | undefined;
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
  private childExited: Promise<void> = Promise.resolve();
  private resolveFirst!: (v: WorkerReady) => void;
  private rejectFirst!: (e: unknown) => void;
  readonly firstReady: Promise<WorkerReady>;
  private firstSettled = false;
  private startupWaiter: Promise<string | null> | undefined;
  private resolveStartupWaiter: ((socket: string | null) => void) | undefined;
  private hasBeenReady = false;

  constructor(private readonly ctx: ManagedLibraryContext) {
    this.accountId = ctx.accountId;
    this.role = ctx.role;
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

  private diagnostic(
    code: string,
    exit_code?: number | null,
    signal?: string | null,
  ) {
    this.ctx.options.onDiagnostic?.({
      code,
      generation: this.generation,
      account_id: this.accountId,
      ...(exit_code === undefined ? {} : { exit_code }),
      ...(signal === undefined ? {} : { signal }),
    });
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
      if (worker !== this.child || this.stopping) return;
      this.diagnostic("web-ipc-disconnected");
      this.rejectFirst(new WebSupervisorError("web-ipc-disconnected"));
      this.ctx.onProtocolFailure();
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

  private async handoff(request: ConfigurationApplyRequest) {
    const current = () =>
      !this.applyCancelled &&
      !this.stopping &&
      this.apply?.request_id === request.request_id;
    try {
      const initial = await this.inspect();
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
          await sleep(this.ctx.options.pollMs ?? 100);
        }
      }
      if (!current()) return;
      this.update({ state: "waiting", can_cancel: true });
      for (;;) {
        if (!current()) return;
        const snapshot = await this.inspect();
        if (!current()) return;
        if (snapshot.binding_revision !== request.target_binding_revision) {
          this.failApply("configuration-apply-target-stale");
          return;
        }
        this.update({ blockers: snapshot.blockers });
        if (
          Object.values(snapshot.blockers).some((n) => n > 0) ||
          snapshot.external_busy
        ) {
          await sleep(this.ctx.options.pollMs ?? 100);
          continue;
        }
        try {
          this.locks.activity = await gate.acquire("activity", "exclusive");
        } catch (error) {
          if (!(error instanceof RestartAdmissionError)) throw error;
          await sleep(this.ctx.options.pollMs ?? 100);
          continue;
        }
        if (!current()) return;
        this.update({ state: "draining" });
        const final = await this.inspect();
        if (!current()) return;
        if (final.binding_revision !== request.target_binding_revision) {
          this.failApply("configuration-apply-target-stale");
          return;
        }
        if (
          Object.values(final.blockers).some((n) => n > 0) ||
          final.external_busy
        ) {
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

  /** Resolve a live Unix socket path, or null when unavailable/crashing/failed (returns 503). */
  async resolveSocket(): Promise<string | null> {
    if (this.stopping || this.failed || this.backingOff) return null;
    if (
      this.child &&
      this.ready &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    ) {
      return this.socketPath;
    }
    if (this.startupWaiter) return this.startupWaiter;
    // If the library has already been running and is currently restarting after a crash,
    // immediately report unavailable (503) until the replacement reports ready.
    if (this.hasBeenReady) return null;
    return null;
  }

  sendSessionRevoked(sessionId: string): void {
    if (!this.child || !this.ready || this.stopping) return;
    this.post(this.child, {
      command: "session-revoked",
      version: 1,
      generation: this.generation,
      session_id: sessionId,
    });
  }

  verifyClient(
    sessionId: string,
    clientId: string,
    csrf?: string,
  ): Promise<PortalClientVerification> {
    if (!this.child || !this.ready || this.stopping || this.failed) {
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
    if (this.stopping) return;
    this.backingOff = false;
    this.failed = false;
    this.ready = undefined;
    this.generation++;
    const generation = this.generation;
    const runtimeId = randomUUID();
    const startupPermit = randomUUID();
    let permitConsumed = false;
    if (!this.hasBeenReady && !this.startupWaiter) {
      this.startupWaiter = new Promise<string | null>((resolve) => {
        this.resolveStartupWaiter = resolve;
      });
    }
    this.update({
      state: "starting",
      runtime_id: runtimeId,
      generation,
      can_cancel: false,
    });
    let startupFailed = false,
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
    const startupTimer = setTimeout(() => {
      startupFailed = true;
      this.diagnostic("web-startup-timeout");
      this.settleStartupWaiter(null);
      this.rejectFirst(new WebSupervisorError("web-startup-timeout"));
      if (!this.hasBeenReady) this.ctx.onProtocolFailure();
      else {
        this.failed = true;
        this.post(worker, { command: "stop", version: 1, generation });
      }
    }, this.ctx.options.startupTimeoutMs ?? 60000);

    let resolveExit!: () => void;
    this.childExited = new Promise<void>((done) => {
      resolveExit = done;
    });

    worker.on("message", (unknownMessage: unknown) => {
      if (worker !== this.child) return;
      if (
        !unknownMessage ||
        typeof unknownMessage !== "object" ||
        Array.isArray(unknownMessage)
      ) {
        startupFailed = true;
        this.diagnostic("web-ipc-invalid");
        this.rejectFirst(new WebSupervisorError("web-ipc-invalid"));
        this.ctx.onProtocolFailure();
        return;
      }
      const message = unknownMessage as Record<string, unknown>;
      if (message.version !== 1 || message.generation !== generation) {
        startupFailed = true;
        this.diagnostic("web-ipc-invalid");
        this.rejectFirst(new WebSupervisorError("web-ipc-invalid"));
        this.ctx.onProtocolFailure();
        return;
      }
      if (message.event === "ready") {
        clearTimeout(startupTimer);
        if (this.stopping) {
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
          this.ctx.onProtocolFailure();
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
        this.hasBeenReady = true;
        this.ready = r;
        this.update({
          state: handoffBootstrap ? "applied" : "idle",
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
            this.ctx.options.onReady?.(r);
            this.resolveFirst(r);
          },
          () => {
            this.diagnostic("web-handoff-release-failed");
            this.settleStartupWaiter(null);
            this.ctx.onProtocolFailure();
          },
        );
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
        const request = message.request as ConfigurationApplyRequest;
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
          can_cancel: true,
          problem: null,
        });
        this.applyRun = (
          this.applyRun?.catch(() => undefined) ?? Promise.resolve()
        ).then(() => this.handoff(request));
        void this.applyRun.catch(() => undefined);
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
        startupFailed = true;
        this.settleStartupWaiter(null);
        if (
          message.code === "web-key-file-invalid" &&
          typeof message.key_file === "string"
        ) {
          this.diagnostic(message.code);
          this.rejectFirst(
            new WebKeyFileError(
              message.key_file,
              typeof message.reason === "string" ? message.reason : "invalid",
            ),
          );
        } else if (
          message.code === "catalog-addition-required" &&
          typeof message.addition === "string"
        ) {
          this.diagnostic(message.code);
          this.rejectFirst(
            new CatalogSchemaError(message.code, undefined, message.addition),
          );
        } else {
          this.diagnostic("web-startup-failed");
          this.rejectFirst(new WebSupervisorError("web-startup-failed"));
        }
      } else if (message.event === "operator-stop") {
        operatorStopped = true;
        this.stopping = true;
        this.ctx.onOperatorStop();
      } else if (message.event === "close-failed") {
        this.stopping = true;
        this.diagnostic("web-close-failed");
        this.update({
          state: "failed",
          can_cancel: false,
          problem: {
            display: "error",
            technical_details: sourceDetails("web-close-failed", "apply"),
          },
        });
        this.ctx.onProtocolFailure();
      } else {
        startupFailed = true;
        this.diagnostic("web-ipc-invalid");
        this.rejectFirst(new WebSupervisorError("web-ipc-invalid"));
        this.ctx.onProtocolFailure();
      }
    });

    worker.once("error", () => {
      clearTimeout(startupTimer);
      startupFailed = true;
      this.diagnostic("web-worker-start-failed");
      this.settleStartupWaiter(null);
      this.rejectFirst(new WebSupervisorError("web-worker-start-failed"));
    });

    worker.once("exit", (code, signal) => {
      clearTimeout(startupTimer);
      resolveExit();
      this.cancelPending();
      if (worker !== this.child) return;
      this.child = undefined;
      if (!workerReady && !this.stopping && !operatorStopped)
        startupFailed = true;
      const planned =
        this.committed && !!this.apply && code === 75 && signal === null;
      this.diagnostic(
        planned ? "web-apply-exit" : "web-worker-exit",
        code,
        signal,
      );
      if (this.stopping || operatorStopped) {
        this.stopping = true;
        this.settleStartupWaiter(null);
        void this.releaseLocks();
        this.rejectFirst(new WebSupervisorError("web-stopped-before-ready"));
        return;
      }
      if (startupFailed) {
        this.failed = true;
        this.settleStartupWaiter(null);
        void this.releaseLocks();
        if (!this.firstSettled) {
          this.rejectFirst(new WebSupervisorError("web-startup-failed"));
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
      void this.releaseLocks().then(async () => {
        const now = Date.now();
        while (this.failures[0] !== undefined && now - this.failures[0] > 60000)
          this.failures.shift();
        if (this.failures.length >= 3) {
          this.backingOff = false;
          this.failed = true;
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
        if (!this.stopping) this.launch(false, null);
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

  async stop(protocolFailed = false): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      this.backingOff = false;
      this.applyCancelled = true;
      this.settleStartupWaiter(null);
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
      if (this.child) {
        this.post(this.child, {
          command: "stop",
          version: 1,
          generation: this.generation,
        });
      }
    }
    await this.childExited;
    await this.applyRun;
    await this.releaseLocks();
  }
}

/**
 * Foreground portal parent (ADR 0081, technical spec 10 §§1–5, 7–8).
 * Owns the sole external TCP listener, accounts.sqlite, authentication/sessions,
 * streaming proxy, and a Map of per-account library worker processes.
 */
export async function startWebSupervisor(
  options: WebSupervisorOptions,
): Promise<WebSupervisor> {
  validateWorkbenchAccess(options.access);
  delete process.env.SCIRETRIEVER_WEB_PASSWORD;

  const systemHome = resolve(options.home);
  const host = options.access.host ?? "0.0.0.0";

  // Resolve and validate web-key before creating accounts.sqlite or opening any library.
  const resolvedKey = await resolveWebKeyFile(
    systemHome,
    options.access.password,
  );
  const keySource =
    options.access.password !== undefined
      ? "configured-password"
      : resolvedKey.generated
        ? "generated"
        : "web-key-file";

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

  // 1. Open or create accounts.sqlite; migrate single-user admin atomically if empty.
  const store = await AccountStore.open(systemHome, {
    initialKey: resolvedKey.key,
    keySource,
    ...(options.beforeMigrationCommit
      ? { beforeMigrationCommit: options.beforeMigrationCommit }
      : {}),
  });

  let portal: PortalHttpServer | undefined;
  const libraries = new Map<string, ManagedLibraryProcess>();
  let stopping = false;
  let protocolFailed = false;
  let resolveStopped!: (code: number) => void;
  const stopped = new Promise<number>((done) => {
    resolveStopped = done;
  });

  async function stop(): Promise<void> {
    if (!stopping) {
      stopping = true;
      // Spec §3.4: stop accepting new requests first, then close all library workers in parallel.
      await portal?.stopAccepting();
      await Promise.allSettled(
        [...libraries.values()].map((lib) => lib.stop(protocolFailed)),
      );
      await portal?.close();
      store.close();
      resolveStopped(protocolFailed ? 1 : 0);
      return;
    }
    await Promise.allSettled(
      [...libraries.values()].map((lib) => lib.stop(protocolFailed)),
    );
    await portal?.close();
    store.close();
  }

  const abort = () => {
    void stop();
  };
  options.signal?.addEventListener("abort", abort, { once: true });

  try {
    const admin = store.findAdminAccount();
    if (!admin) throw new WebSupervisorError("admin-account-missing");

    await mkdir(portalRunDir(systemHome), { recursive: true, mode: 0o700 });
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
      authAssets,
      resolveLibrarySocket: async (accountId) => {
        const lib = libraries.get(accountId);
        if (!lib) return null;
        return lib.resolveSocket();
      },
      verifyClient: async (accountId, sessionId, clientId, csrf) => {
        const lib = libraries.get(accountId);
        if (!lib) return { ok: false, reason: "library-unavailable" };
        return lib.verifyClient(sessionId, clientId, csrf);
      },
      onSessionRevoked: (accountId, sessionId) => {
        libraries.get(accountId)?.sendSessionRevoked(sessionId);
      },
    });

    // 3. Start the always-on admin library process on its private Unix socket.
    const adminSocketPath = accountSocketPath(systemHome, admin.account_id);
    const adminLibrary = new ManagedLibraryProcess({
      accountId: admin.account_id,
      role: admin.role,
      libraryHome: admin.library_home,
      systemHome,
      socketPath: adminSocketPath,
      entry,
      portal,
      keyFile: resolvedKey.keyFile,
      options,
      onOperatorStop: () => {
        void stop();
      },
      onProtocolFailure: () => {
        protocolFailed = true;
        void stop();
      },
    });
    libraries.set(admin.account_id, adminLibrary);
    adminLibrary.launch(false, null);

    await adminLibrary.firstReady;
    if (options.signal?.aborted) await stop();

    return {
      get ready() {
        return adminLibrary.ready!;
      },
      get state() {
        return adminLibrary.state;
      },
      accountId: admin.account_id,
      socketPath: adminSocketPath,
      stopped: stopped.finally(() =>
        options.signal?.removeEventListener("abort", abort),
      ),
      close: stop,
    };
  } catch (error) {
    protocolFailed = true;
    await stop();
    options.signal?.removeEventListener("abort", abort);
    throw error;
  }
}
