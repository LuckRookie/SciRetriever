import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { startProductionWorkbench } from "../bootstrap/workbench.js";
import { AccountConfigurationError } from "../configuration/account-layer.js";
import { installServerFileLog } from "../logging/file-sink.js";
import { loadAccountLibraryContext } from "../configuration/account-library.js";
import {
  sourceConfiguration,
  sourceBindingRevision,
} from "../configuration/sources.js";
import {
  AccountCredentialSectionError,
  bundlePreview,
  CredentialBoundaryError,
} from "../configuration/credentials.js";
import { ConfigurationBoundaryError } from "../configuration/index.js";
import {
  ConfigurationOwnerError,
  SYSTEM_SERVICES_SOURCE,
} from "../configuration/owner.js";
import {
  ConfigurationStartupPreflightError,
  validateStartupConfigurationAndCredentials,
} from "../configuration/startup-preflight.js";
import { ManagedConfigurationLifecycle } from "../configuration/apply.js";
import { issueRestartBootstrapPermit } from "../application/restart-admission.js";
import { acquireExecutionRuntime } from "../storage/execution/runtime-owner.js";
import { CatalogSchemaError } from "../storage/sqlite/schema-path.js";
import { WriteAdmissionError } from "../storage/write-admission.js";
import { findWebKeyFileError } from "../workbench/web-key.js";
import {
  NetworkConfigurationError,
  parseConfigurationApplyState,
} from "@sciretriever/contracts";
import { IpcPortalResourceClient } from "./portal-resource-ipc.js";
import type { WebWorkerStart } from "./web-supervisor.js";

function classifyStartupFailure(rawError: unknown): {
  readonly code: string;
  readonly reason: string;
  readonly key_file?: string;
  readonly addition?: string;
} {
  let error: unknown = rawError;
  if (error instanceof AggregateError && error.errors.length > 0)
    error = error.errors[0];
  if (
    error instanceof ConfigurationStartupPreflightError ||
    error instanceof AccountConfigurationError
  )
    return { code: error.code, reason: error.reason.slice(0, 256) };
  if (error instanceof AccountCredentialSectionError)
    return {
      code: "account-configuration-invalid",
      reason: error.message.slice(0, 256),
    };
  if (error instanceof CredentialBoundaryError)
    return {
      code: "configuration-credential-invalid",
      reason: "缺少运行所需的密钥，或密钥文件有误。",
    };
  if (error instanceof ConfigurationOwnerError)
    return {
      code: error.code,
      reason: (error.reason ?? "配置未通过校验。").slice(0, 256),
    };
  if (error instanceof ConfigurationBoundaryError)
    return { code: "configuration-invalid", reason: "配置文件有误。" };
  if (error instanceof NetworkConfigurationError)
    return {
      code: error.code,
      reason: `网络配置有误（${error.code}）。`,
    };
  const keyError = findWebKeyFileError(error);
  if (keyError)
    return {
      code: keyError.code,
      key_file: keyError.keyFile,
      reason: keyError.reason.slice(0, 256),
    };
  if (error instanceof CatalogSchemaError)
    return {
      code: error.code,
      ...(error.addition ? { addition: error.addition } : {}),
      reason: error.addition
        ? `文献库需要先升级数据库：${error.addition}`
        : `文献库数据库有误（${error.code}）。`,
    };
  if (error instanceof WriteAdmissionError)
    return { code: error.code, reason: "文献库正被另一个进程占用。" };
  if (error instanceof Error && error.message === "startup-target-stale")
    return {
      code: "startup-target-stale",
      reason: "文献库启动时配置发生了变化，请重试。",
    };
  if (error instanceof Error) {
    if (error.message.startsWith("Portal socket path is not a socket:")) {
      return {
        code: "web-socket-path-invalid",
        reason: "文献库内部 socket 路径被非 socket 文件占用。",
      };
    }
    const errno = error as NodeJS.ErrnoException & { syscall?: string };
    if (errno.code === "EINVAL" || errno.code === "ENAMETOOLONG") {
      return {
        code: "web-socket-listen-failed",
        reason: `文献库内部 Unix socket 监听失败（${errno.code}，路径可能过长或无效）。`,
      };
    }
    if (
      errno.syscall === "listen" &&
      typeof errno.code === "string" &&
      errno.code.length > 0
    ) {
      return {
        code: "web-socket-listen-failed",
        reason: `文献库内部 Unix socket 监听失败（${errno.code}）。`,
      };
    }
  }
  return {
    code: "web-startup-failed",
    reason: "文献库启动失败。",
  };
}

async function probeWithRetry<T>(
  read: () => Promise<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return { ok: true, value: await read() };
    } catch {
      // Retry once on transient read failure; caller treats persistent failure as busy.
    }
  }
  return { ok: false };
}

/** Spec §3.3: busy if active work runs now; retry once on transient read errors and stay busy if unknown. */
export async function inspectWorkerBusy(
  running:
    | Pick<
        Awaited<ReturnType<typeof startProductionWorkbench>>,
        "application" | "transportBusy"
      >
    | undefined,
): Promise<{ readonly busy: boolean; readonly reasons: readonly string[] }> {
  const reasons: string[] = [];
  if (running) {
    const app = running.application;
    const blockers = app.restartAdmission?.blockers();
    if (
      blockers &&
      (blockers.foreground > 0 ||
        blockers.probes > 0 ||
        blockers.browser_transfers > 0)
    )
      reasons.push("foreground");
    if ((app.execution?.transfers.activeCount() ?? 0) > 0)
      reasons.push("browser-transfers");
    if (app.jobs) {
      const jobs = await probeWithRetry(() =>
        app.jobs!.listJobs(1, "oldest", null, ["queued", "running"]),
      );
      if (!jobs.ok) reasons.push("jobs-unknown");
      else if (jobs.value.length > 0) reasons.push("jobs");
    }
    if (app.importSessions) {
      const imports = await probeWithRetry(() =>
        app.importSessions!.hasActiveWork(),
      );
      if (!imports.ok) reasons.push("imports-unknown");
      else if (imports.value) reasons.push("imports");
    }
    const transport = running.transportBusy?.();
    if (transport) {
      if (transport.activeWrites > 0) reasons.push("http-writes");
      if (transport.webSockets > 0) reasons.push("websocket");
      if (transport.sseStreams > 0) reasons.push("sse");
    }
  }
  return { busy: reasons.length > 0, reasons: [...new Set(reasons)] };
}

/** Shared private worker runtime, with an offline composition seam for lifecycle tests. */
export function runWebWorker(
  startWorkbench: typeof startProductionWorkbench = startProductionWorkbench,
): void {
  /** Private IPC-only worker; it is deliberately not a CLI subcommand. */
  let start: WebWorkerStart | undefined;
  let running: Awaited<ReturnType<typeof startProductionWorkbench>> | undefined;
  let lifecycle: ManagedConfigurationLifecycle | undefined;
  let fileLog: { close(): void } | undefined;
  let starting: Promise<void> | undefined, closing: Promise<void> | undefined;
  const cancelRequests = new Map<string, (accepted: boolean) => void>();
  const publishAcks = new Map<string, () => void>();
  const send = (value: object, onSent?: () => void) => {
    if (!process.connected) {
      onSent?.();
      return;
    }
    try {
      process.send?.(value, (error: Error | null) => {
        if (error) void close(0);
        onSent?.();
      });
    } catch {
      onSent?.();
      void close(0);
    }
  };
  const packet = (value: object) => ({
    version: 1,
    generation: start?.generation ?? 0,
    ...value,
  });
  const portalResources = new IpcPortalResourceClient((event) =>
    send(packet(event)),
  );
  const runDetached = AsyncLocalStorage.snapshot();
  let libraryStatsInFlight: Promise<void> | undefined;
  let libraryStatsDirty = false;
  function reportLibraryStats(): Promise<void> {
    if (closing || !running) return Promise.resolve();
    if (libraryStatsInFlight) {
      libraryStatsDirty = true;
      return libraryStatsInFlight;
    }
    libraryStatsInFlight = (async () => {
      do {
        libraryStatsDirty = false;
        if (closing || !running) break;
        try {
          // Reuse the exact count shown on the Library page (`collection_scope: "collected"`, spec §12.1).
          const counts = await running.application.library.counts({
            collection_scope: "collected",
          });
          if (!closing) {
            send(packet({ event: "library-stats", literatures: counts.total }));
          }
        } catch {
          // Best-effort count reporting must never disrupt library operations.
        }
      } while (libraryStatsDirty && !closing && running);
    })().finally(() => {
      libraryStatsInFlight = undefined;
    });
    return libraryStatsInFlight;
  }
  const triggerLibraryStats = () => {
    if (!closing)
      runDetached(() => setImmediate(() => void reportLibraryStats()));
  };
  async function close(code: number): Promise<void> {
    if (closing) return closing;
    closing = (async () => {
      await starting;
      try {
        portalResources.stopAdmissions();
        await running?.close();
        process.exitCode = code;
      } catch {
        send(packet({ event: "close-failed" }));
        process.exitCode = 1;
      } finally {
        portalResources.close();
        fileLog?.close();
        if (process.connected) process.disconnect?.();
      }
    })();
    return closing;
  }
  async function boot(request: WebWorkerStart): Promise<void> {
    fileLog = installServerFileLog(request.library_home, { role: "library" });
    const {
      owner,
      snapshot,
      credentials,
      systemConfiguration,
      systemCredentials,
      isIsolatedLibrary,
      parsing,
      internalToSharedModels,
    } = await loadAccountLibraryContext(
      request.system_home,
      request.library_home,
      {
        ensureAdminStoragePaths: !request.handoff && request.role !== "member",
        role: request.role,
      },
    );
    validateStartupConfigurationAndCredentials({
      configuration: snapshot.configuration,
      credentials,
      services: snapshot.services ?? SYSTEM_SERVICES_SOURCE,
      ...(parsing ? { parsing } : {}),
      ...(internalToSharedModels ? { internalToSharedModels } : {}),
      isIsolatedLibrary,
      systemConfiguration,
      systemCredentials,
    });
    if (
      request.target_binding_revision &&
      sourceBindingRevision(
        snapshot.configuration,
        bundlePreview(credentials),
      ) !== request.target_binding_revision
    )
      throw new Error("startup-target-stale");
    lifecycle = new ManagedConfigurationLifecycle(
      request.runtime_id,
      request.generation,
      request.apply_state,
      (value, auto) => send(packet({ event: "apply", request: value, auto })),
      (value) =>
        new Promise<boolean>((resolve) => {
          const nonce = randomUUID();
          cancelRequests.set(nonce, resolve);
          send(packet({ event: "cancel", request: value, nonce }));
        }),
    );
    const notifySystemConfigPublished =
      request.role === "admin"
        ? (sections: readonly string[]) =>
            new Promise<void>((resolve) => {
              const nonce = randomUUID();
              const timer = setTimeout(() => {
                publishAcks.delete(nonce);
                resolve();
              }, 2000);
              timer.unref();
              publishAcks.set(nonce, () => {
                clearTimeout(timer);
                resolve();
              });
              send(
                packet({
                  event: "system-config-published",
                  nonce,
                  sections: [...sections],
                }),
              );
            })
        : undefined;
    running = await startWorkbench({
      home: request.library_home,
      systemHome: request.system_home,
      portal: {
        accountId: request.account_id,
        role: request.role,
        socketPath: request.socket_path,
        externalHost: request.portal_host,
        externalPort: request.portal_port,
      },
      lifecycle,
      ...(notifySystemConfigPublished
        ? { onSystemConfigurationPublished: notifySystemConfigPublished }
        : {}),
      applicationOptions: {
        systemHome: request.system_home,
        configurationOwner: owner,
        configurationSnapshot: snapshot,
        startupCredentials: credentials,
        isIsolatedLibrary,
        ...(internalToSharedModels ? { internalToSharedModels } : {}),
        systemConfiguration,
        systemCredentials,
        portalGate: portalResources,
        portalQuota: portalResources,
        networkBudget: portalResources.networkBudget,
        onLibraryCountChanged: triggerLibraryStats,
        ...(request.handoff
          ? {
              restartBootstrapPermit: issueRestartBootstrapPermit(
                request.parent_pid,
              ),
            }
          : {}),
      },
    });
    await lifecycle.ready();
    if (request.handoff) running.application.restartAdmission!.freeze(true);
    const d = await sourceConfiguration(owner).directory();
    if (
      request.target_binding_revision &&
      d.binding_revision !== request.target_binding_revision
    )
      throw new Error("startup-target-stale");
    // Send initial library count right before `ready` over FIFO IPC so the portal
    // has the up-to-date count as soon as the worker becomes ready (spec §12.1).
    await reportLibraryStats();
    send(
      packet({
        event: "ready",
        account_id: request.account_id,
        startup_permit: request.startup_permit,
        socket_path: request.socket_path,
        pid: process.pid,
        runtime_id: request.runtime_id,
        binding_revision: d.runtime!.binding_revision,
        catalog: running.application.configuration.paths.catalog_path,
      }),
    );
  }
  async function inspect(nonce: unknown): Promise<void> {
    if (!lifecycle || typeof nonce !== "string") throw new Error("ipc-invalid");
    const inspection = await lifecycle.inspect();
    if (!Object.values(inspection.blockers).some((n) => n > 0)) {
      try {
        const lease = await acquireExecutionRuntime(inspection.catalog);
        await lease.release();
      } catch (error) {
        if (
          error instanceof WriteAdmissionError &&
          error.code === "write-admission-conflict"
        )
          Object.assign(inspection, { external_busy: true });
        else throw error;
      }
    }
    send(packet({ event: "inspect-result", nonce, inspection }));
  }
  /** Spec §3.3: busy if any queued/running task, active import/foreground write, open WS, or open SSE. */
  async function reportBusy(nonce: unknown): Promise<void> {
    if (typeof nonce !== "string") throw new Error("ipc-invalid");
    const status = await inspectWorkerBusy(running);
    send(packet({ event: "busy-result", nonce, ...status }));
  }
  if (!process.send || !process.connected) process.exitCode = 1;
  else {
    process.on("message", (value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        void close(1);
        return;
      }
      const m = value as Record<string, unknown>;
      if (!start) {
        if (
          m.command !== "start" ||
          m.version !== 1 ||
          m.parent_pid !== process.ppid ||
          !Number.isSafeInteger(m.generation) ||
          typeof m.runtime_id !== "string" ||
          typeof m.account_id !== "string" ||
          !m.account_id.length ||
          (m.role !== "admin" && m.role !== "member") ||
          typeof m.library_home !== "string" ||
          !m.library_home.startsWith("/") ||
          typeof m.system_home !== "string" ||
          !m.system_home.startsWith("/") ||
          typeof m.socket_path !== "string" ||
          !m.socket_path.startsWith("/") ||
          typeof m.portal_host !== "string" ||
          typeof m.portal_port !== "number" ||
          typeof m.portal_origin !== "string" ||
          typeof m.startup_permit !== "string" ||
          !m.startup_permit.length
        ) {
          process.exitCode = 1;
          if (process.connected) process.disconnect?.();
          return;
        }
        start = m as unknown as WebWorkerStart;
        starting = boot(start).catch(async (error: unknown) => {
          const failure = classifyStartupFailure(error);
          portalResources.close();
          if (running) {
            const partial = running;
            running = undefined;
            await partial.close().catch(() => undefined);
          }
          process.exitCode = 1;
          send(
            packet({
              event: "startup-failed",
              ...failure,
            }),
            () => {
              if (process.connected) process.disconnect?.();
            },
          );
          const exitGuard = setTimeout(() => {
            process.exit(1);
          }, 1000);
          exitGuard.unref();
        });
        return;
      }
      if (m.version !== 1 || m.generation !== start.generation) {
        void close(1);
        return;
      }
      if (portalResources.handleCommand(m)) return;
      if (m.command === "stop") {
        void close(0);
        return;
      }
      if (m.command === "system-config-published-ack") {
        const nonce = String(m.nonce);
        publishAcks.get(nonce)?.();
        publishAcks.delete(nonce);
        return;
      }
      if (m.command === "saved") return void lifecycle?.saved();
      if (m.command === "session-revoked") {
        if (typeof m.session_id === "string" && m.session_id.length) {
          running?.revokeAuthSession?.(m.session_id);
        }
        return;
      }
      if (m.command === "verify-client") {
        const nonce = typeof m.nonce === "string" ? m.nonce : "";
        const sessionId = typeof m.session_id === "string" ? m.session_id : "";
        const clientId = typeof m.client_id === "string" ? m.client_id : "";
        const csrf = typeof m.csrf === "string" ? m.csrf : undefined;
        const result = running?.verifyClientGrant?.(
          sessionId,
          clientId,
          csrf,
        ) ?? { ok: false as const, reason: "client-required" as const };
        send(
          packet({
            event: "verify-client-result",
            nonce,
            ok: result.ok,
            ...(result.ok ? {} : { reason: result.reason }),
          }),
        );
        return;
      }
      if (m.command === "busy") {
        void reportBusy(m.nonce).catch(() => {
          send(
            packet({
              event: "busy-result",
              nonce: m.nonce,
              busy: true,
              reasons: ["busy-check-failed"],
            }),
          );
        });
        return;
      }
      if (m.command === "state") {
        try {
          lifecycle?.update(parseConfigurationApplyState(m.state));
        } catch {
          void close(1);
        }
        return;
      }
      if (m.command === "open") {
        running?.application.restartAdmission?.freeze(false);
        return;
      }
      if (m.command === "inspect") {
        void inspect(m.nonce).catch(() => {
          send(packet({ event: "inspect-failed", nonce: m.nonce }));
        });
        return;
      }
      if (m.command === "cancel-result") {
        const nonce = String(m.nonce);
        cancelRequests.get(nonce)?.(m.accepted === true);
        cancelRequests.delete(nonce);
        return;
      }
      if (m.command === "commit") {
        const state = lifecycle?.state();
        if (
          !state ||
          state.request_id !== m.request_id ||
          state.target_binding_revision !== m.target_binding_revision ||
          state.can_cancel
        ) {
          void close(1);
          return;
        }
        void close(75);
        return;
      }
      void close(1);
    });
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        send(packet({ event: "operator-stop" }));
        void close(0);
      });
    process.once("disconnect", () => {
      portalResources.close();
      for (const resolve of cancelRequests.values()) resolve(false);
      cancelRequests.clear();
      void close(0);
    });
  }
}
