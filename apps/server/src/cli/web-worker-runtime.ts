import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { startProductionWorkbench } from "../bootstrap/workbench.js";
import { TypeScriptConfigurationOwner } from "../configuration/owner.js";
import {
  sourceConfiguration,
  sourceBindingRevision,
} from "../configuration/sources.js";
import {
  bundlePreview,
  loadCredentialBundle,
} from "../configuration/credentials.js";
import { ManagedConfigurationLifecycle } from "../configuration/apply.js";
import { issueRestartBootstrapPermit } from "../application/restart-admission.js";
import { acquireExecutionRuntime } from "../storage/execution/runtime-owner.js";
import { CatalogSchemaError } from "../storage/sqlite/schema-path.js";
import { WriteAdmissionError } from "../storage/write-admission.js";
import { findWebKeyFileError } from "../workbench/web-key.js";
import { parseConfigurationApplyState } from "@sciretriever/contracts";
import type { WebWorkerStart } from "./web-supervisor.js";

/** Shared private worker runtime, with an offline composition seam for lifecycle tests. */
export function runWebWorker(
  startWorkbench: typeof startProductionWorkbench = startProductionWorkbench,
): void {
  /** Private IPC-only worker; it is deliberately not a CLI subcommand. */
  let start: WebWorkerStart | undefined;
  let running: Awaited<ReturnType<typeof startProductionWorkbench>> | undefined;
  let lifecycle: ManagedConfigurationLifecycle | undefined;
  let starting: Promise<void> | undefined, closing: Promise<void> | undefined;
  const cancelRequests = new Map<string, (accepted: boolean) => void>();
  const send = (value: object) => {
    if (!process.connected) return;
    try {
      process.send?.(value, (error: Error | null) => {
        if (error) void close(0);
      });
    } catch {
      void close(0);
    }
  };
  function packet(value: object) {
    return { version: 1, generation: start?.generation ?? 0, ...value };
  }
  async function close(code: number): Promise<void> {
    if (closing) return closing;
    closing = (async () => {
      await starting;
      try {
        await running?.close();
        process.exitCode = code;
        if (process.connected) process.disconnect?.();
      } catch {
        send(packet({ event: "close-failed" }));
        process.exitCode = 1;
        if (process.connected) process.disconnect?.();
      }
    })();
    return closing;
  }
  async function boot(request: WebWorkerStart): Promise<void> {
    const owner = new TypeScriptConfigurationOwner(request.system_home);
    // Member libraries read system config without ever writing paths back to system config.toml.
    // Admin initial boot persists default storage paths as before.
    const rawSnapshot =
      request.handoff || request.role === "member"
        ? await owner.read()
        : await owner.ensureStoragePaths();
    const snapshot =
      request.role === "member"
        ? {
            ...rawSnapshot,
            configuration: Object.freeze({
              ...rawSnapshot.configuration,
              paths: Object.freeze({
                catalog_path: join(
                  request.library_home,
                  ".sciretriever",
                  "catalog.sqlite",
                ),
                artifact_root: join(
                  request.library_home,
                  ".sciretriever",
                  "artifacts",
                ),
              }),
            }),
          }
        : rawSnapshot;
    const credentials = await loadCredentialBundle(request.system_home);
    if (
      request.target_binding_revision &&
      sourceBindingRevision(
        rawSnapshot.configuration,
        bundlePreview(credentials),
      ) !== request.target_binding_revision
    )
      throw new Error("startup-target-stale");
    lifecycle = new ManagedConfigurationLifecycle(
      request.runtime_id,
      request.generation,
      request.apply_state,
      (value) => send(packet({ event: "apply", request: value })),
      (value) =>
        new Promise<boolean>((resolve) => {
          const nonce = randomUUID();
          cancelRequests.set(nonce, resolve);
          send(packet({ event: "cancel", request: value, nonce }));
        }),
    );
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
      applicationOptions: {
        systemHome: request.system_home,
        configurationOwner: owner,
        configurationSnapshot: snapshot,
        startupCredentials: credentials,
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
    const reasons: string[] = [];
    if (running) {
      const app = running.application;
      const blockers = app.restartAdmission?.blockers();
      if (
        blockers &&
        (blockers.foreground > 0 ||
          blockers.probes > 0 ||
          blockers.browser_transfers > 0)
      ) {
        reasons.push("foreground");
      }
      if ((app.execution?.transfers.activeCount() ?? 0) > 0) {
        reasons.push("browser-transfers");
      }
      const activeJobs =
        (await app.jobs?.listJobs(1, "oldest", null, ["queued", "running"])) ??
        [];
      if (activeJobs.length > 0) reasons.push("jobs");
      if (app.importSessions) {
        const activeImports = await app.importSessions
          .list(null, 1, { states: ["collecting", "running"] })
          .catch(() => ({ items: [] }));
        if (activeImports.items.length > 0) reasons.push("imports");
      }
      const transport = running.transportBusy?.();
      if (transport) {
        if (transport.activeWrites > 0) reasons.push("http-writes");
        if (transport.webSockets > 0) reasons.push("websocket");
        if (transport.sseStreams > 0) reasons.push("sse");
      }
    }
    send(
      packet({
        event: "busy-result",
        nonce,
        busy: reasons.length > 0,
        reasons: [...new Set(reasons)],
      }),
    );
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
        starting = boot(start).catch((error: unknown) => {
          const keyError = findWebKeyFileError(error);
          send(
            packet({
              event: "startup-failed",
              ...(keyError
                ? {
                    code: keyError.code,
                    key_file: keyError.keyFile,
                    reason: keyError.reason,
                  }
                : error instanceof CatalogSchemaError &&
                    error.code === "catalog-addition-required"
                  ? { code: error.code, addition: error.addition }
                  : {}),
            }),
          );
          process.exitCode = 1;
          if (process.connected) process.disconnect?.();
        });
        return;
      }
      if (m.version !== 1 || m.generation !== start.generation) {
        void close(1);
        return;
      }
      if (m.command === "stop") {
        void close(0);
        return;
      }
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
      for (const resolve of cancelRequests.values()) resolve(false);
      cancelRequests.clear();
      void close(0);
    });
  }
}
