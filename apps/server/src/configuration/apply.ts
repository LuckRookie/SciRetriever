import { randomUUID } from "node:crypto";
import {
  parseConfigurationApplyRequest,
  parseConfigurationApplyCancelRequest,
  type ConfigurationApplyState,
  type ConfigurationApplyRequest,
  type ConfigurationApplyCancelRequest,
} from "@sciretriever/contracts";
import type { Application } from "../bootstrap/application.js";
import {
  sourceConfiguration,
  sourceDetails,
  SourceConfigurationError,
  type SourceConfigurationOwner,
} from "./sources.js";
import { unmanagedApply } from "./unmanaged-apply.js";
import { LayeredConfigurationOwner } from "./account-layer.js";
import { sourceProbes } from "./source-probes.js";
import {
  ConfigurationStartupPreflightError,
  preflightConfigurationBeforeApply,
} from "./startup-preflight.js";

/** How long after the last save, and between two looks at a busy library. */
const QUIET_MS = 5_000;
/** Once handing over has begun no new work is taken. */
const HANDING_OVER = ["waiting", "draining", "stopping"];
export interface ConfigurationLifecycle {
  state(): ConfigurationApplyState;
  request(value: unknown): Promise<ConfigurationApplyState>;
  cancel(value: unknown): Promise<ConfigurationApplyState>;
  flushed(): void;
  /** Requests being answered, browser views being watched, imports running. */
  serving: () => number;
  /** After every save through the service; never fails the save. */
  saved(): Promise<void>;
  bind(application: Application, sources: SourceConfigurationOwner): void;
}
export class ManagedConfigurationLifecycle implements ConfigurationLifecycle {
  private app: Application | undefined;
  private sources: SourceConfigurationOwner | undefined;
  private current: ConfigurationApplyState;
  private unflushed: ConfigurationApplyRequest | undefined;
  private saves = 0;
  /** The revision last saved through the service, when it is to apply by itself. */
  private target: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  serving: () => number = () => 0;
  constructor(
    readonly runtimeId: string,
    readonly generation: number,
    initial: ConfigurationApplyState | undefined,
    private readonly sendApply: (
      request: ConfigurationApplyRequest,
      auto: boolean,
    ) => void,
    private readonly sendCancel: (
      request: ConfigurationApplyCancelRequest,
    ) => Promise<boolean>,
    private readonly quietMs = QUIET_MS,
  ) {
    this.current = initial
      ? { ...initial, runtime_id: runtimeId, generation }
      : {
          ...unmanagedApply(),
          managed: true,
          runtime_id: runtimeId,
          generation,
          state: "starting",
        };
  }
  bind(application: Application, sources: SourceConfigurationOwner) {
    this.app = application;
    this.sources = sources;
    sources.lifecycle = this;
    if (sources.runtime)
      sources.runtime = { ...sources.runtime, runtime_id: this.runtimeId };
    const binding = sources.runtime?.configuration;
    void binding;
    sources.applyState = () => this.state();
    sources.admission = (work) => application.restartAdmission!.newWork(work);
  }
  async ready(): Promise<void> {
    if (!this.sources)
      throw new SourceConfigurationError("configuration-apply-busy");
    const directory = await this.sources.directory();
    this.update({
      ...this.current,
      state: this.current.state === "starting" ? "idle" : this.current.state,
      current_binding_revision: directory.runtime!.binding_revision,
      can_cancel: false,
    });
  }
  state(): ConfigurationApplyState {
    return this.current;
  }
  private pending(
    request: ConfigurationApplyRequest,
  ): ConfigurationApplyState | null {
    if (!HANDING_OVER.includes(this.current.state)) return null;
    if (
      request.target_binding_revision === this.current.target_binding_revision
    )
      return this.current;
    throw new SourceConfigurationError("configuration-apply-busy");
  }
  update(value: ConfigurationApplyState): void {
    this.current = {
      ...value,
      runtime_id: this.runtimeId,
      generation: this.generation,
      updated_at: new Date().toISOString(),
    };
    this.app?.restartAdmission?.freeze(HANDING_OVER.includes(value.state));
    clearTimeout(this.timer);
    if (value.state === "pending")
      this.timer = setTimeout(() => void this.settle(), this.quietMs).unref();
  }
  /**
   * A save applies by itself (01 4.3.3). A changed library or file location
   * never does: the restart could open an empty library.
   */
  async saved(): Promise<void> {
    const save = ++this.saves;
    try {
      const { binding_revision, blockers } = await this.inspect(),
        due = await this.due(binding_revision);
      if (save !== this.saves) return;
      this.target = due;
      if (due && !HANDING_OVER.includes(this.current.state))
        this.update({
          ...this.current,
          state: "pending",
          problem: null,
          reason: null,
          // The one request surely being answered is the save itself.
          blockers: { ...blockers, foreground: 0 },
        });
      else if (["pending", "failed"].includes(this.current.state))
        this.update({ ...this.current, state: "idle" });
    } catch {
      // Saved all the same: 应用配置 stays for a person to press.
    }
  }
  /**
   * The revision of what this library's own people saved, while it may apply
   * by itself; for a member their layer alone, whatever the system layer does.
   */
  private async due(binding: string): Promise<string | null> {
    const { owner, library, runtime } = this.sources!,
      { paths } = (await library.read()).configuration;
    if (
      binding === this.current.current_binding_revision ||
      JSON.stringify(paths) !== JSON.stringify(runtime!.configuration.paths)
    )
      return null;
    return owner instanceof LayeredConfigurationOwner
      ? (await owner.synthesizeCurrent()).accountRevision
      : binding;
  }
  /** Looks whether the library is idle, taking no lock; only then hands over. */
  private async settle(): Promise<void> {
    const pending = this.current;
    try {
      await preflightConfigurationBeforeApply(this.sources!.library);
      const { binding_revision, blockers } = await this.inspect(),
        due = await this.due(binding_revision);
      if (
        !blockers.foreground &&
        (await this.app!.restartAdmission!.occupied())
      )
        blockers.foreground = 1;
      if (this.current !== pending) return;
      // Changed since by editing the file: that is a person's to apply.
      if (due === null || due !== this.target)
        return this.update({ ...pending, state: "idle" });
      if (Object.values(blockers).some((n) => n > 0))
        return this.update({ ...pending, blockers });
      const request = {
        request_id: randomUUID(),
        runtime_id: this.runtimeId,
        target_binding_revision: binding_revision,
      };
      this.update({ ...pending, ...request, state: "waiting", blockers });
      this.sendApply(request, true);
    } catch (error) {
      if (this.current === pending) this.refuse(error);
    }
  }
  private refuse(error: unknown): void {
    if (error instanceof ConfigurationStartupPreflightError)
      this.fail(error.code, error.reason);
    else this.fail("configuration-apply-handoff-failed");
  }
  async request(value: unknown): Promise<ConfigurationApplyState> {
    const request = parseConfigurationApplyRequest(value);
    if (!this.sources || request.runtime_id !== this.runtimeId)
      throw new SourceConfigurationError("source-configuration-conflict");
    const inFlight = this.pending(request);
    if (inFlight) return inFlight;
    const directory = await this.sources.directory();
    if (directory.binding_revision !== request.target_binding_revision)
      throw new SourceConfigurationError(
        "source-configuration-conflict",
        directory.binding_revision,
      );
    // Check the target before anything waits on it; then look again for a
    // request that started meanwhile, so concurrent requests still coalesce.
    try {
      await preflightConfigurationBeforeApply(this.sources.library);
    } catch (error) {
      if (!HANDING_OVER.includes(this.current.state)) this.refuse(error);
      throw error;
    }
    const raced = this.pending(request);
    if (raced) return raced;
    this.update({
      ...this.current,
      state: "waiting",
      request_id: request.request_id,
      target_binding_revision: request.target_binding_revision,
      can_cancel: true,
      problem: null,
      reason: null,
    });
    this.unflushed = request;
    return this.current;
  }
  flushed(): void {
    const request = this.unflushed;
    if (!request) return;
    this.unflushed = undefined;
    this.sendApply(request, false);
  }
  async cancel(value: unknown): Promise<ConfigurationApplyState> {
    const request = parseConfigurationApplyCancelRequest(value);
    if (
      request.runtime_id !== this.runtimeId ||
      request.request_id !== this.current.request_id ||
      !this.current.can_cancel
    )
      throw new SourceConfigurationError("source-configuration-conflict");
    if (this.unflushed) {
      this.unflushed = undefined;
      this.update({ ...this.current, state: "cancelled", can_cancel: false });
      return this.current;
    }
    if (!(await this.sendCancel(request)))
      throw new SourceConfigurationError("source-configuration-conflict");
    if (this.current.request_id === request.request_id)
      this.update({ ...this.current, state: "cancelled", can_cancel: false });
    return this.current;
  }
  async inspect() {
    if (!this.app || !this.sources) throw new Error("lifecycle-not-bound");
    const local = this.app.restartAdmission!.blockers();
    local.foreground = Math.max(local.foreground, this.serving());
    local.browser_transfers = Math.max(
      local.browser_transfers,
      this.app.execution?.transfers.activeCount() ?? 0,
    );
    let queued = 0,
      running = 0,
      before: import("../storage/sqlite/worker.js").ExecutionJobCursor | null =
        null;
    for (;;) {
      const jobs: readonly import("../storage/sqlite/worker.js").ExecutionJobListItem[] =
        (await this.app.jobs?.listJobs(1000, "newest", before, [
          "queued",
          "running",
        ])) ?? [];
      for (const job of jobs) {
        // Saved without being started, a task stays as it is over a restart.
        if (job.status === "queued") queued += Number(job.start_requested);
        else if (job.status === "running") running++;
      }
      if (jobs.length < 1000) break;
      const last: import("../storage/sqlite/worker.js").ExecutionJobListItem =
        jobs.at(-1)!;
      const nextBefore = { job_id: last.job_id, timestamp: last.created_at };
      if (
        before !== null &&
        before.job_id === nextBefore.job_id &&
        before.timestamp === nextBefore.timestamp
      )
        break;
      before = nextBefore;
    }
    const directory = await this.sources.directory();
    return {
      blockers: {
        ...local,
        queued,
        running,
        probes: Math.max(
          local.probes,
          sourceProbes(sourceConfiguration(this.sources.owner)).activeCount,
        ),
      },
      binding_revision: directory.binding_revision,
      catalog: (await this.sources.library.read()).configuration.paths
        .catalog_path!,
    };
  }
  fail(code: string, reason: string | null = null) {
    this.update({
      ...this.current,
      state: "failed",
      can_cancel: false,
      problem: {
        display: "error",
        technical_details: sourceDetails(code, "apply"),
      },
      reason,
    });
  }
}
