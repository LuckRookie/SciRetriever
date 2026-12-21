import { parseLiteratureId } from "@sciretriever/contracts";
import type { ArchiveService } from "../archive/service.js";
import type { ProcessingTaskService } from "../application/jobs/processing.js";
import type { ExecutionJobService } from "../application/jobs/service.js";
import { withActivity } from "../logging/activity.js";
import { createLogger } from "../logging/index.js";
import type { ExecutionRepository } from "../storage/execution/repository.js";
import type {
  CaptureJobState,
  CaptureWrite,
  StoredCapture,
  StoredCaptureFollowUp,
} from "../storage/sqlite/capture-engine.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import {
  hasPendingCaptureFollowUp,
  isCaptureMetadataPending,
  sleepAbortable,
} from "./capture-helpers.js";

const DEFAULT_FILE_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_POLL_MS = 50;
const DEFAULT_MAX_POLL_MS = 2000;
const MAX_STEP_ATTEMPTS = 3;
const TERMINAL_JOB_STATES = new Set(["completed", "failed", "cancelled"]);

export interface CaptureFollowUpRuntime {
  readonly jobs: ExecutionRepository | null;
  readonly jobService: ExecutionJobService | null;
  readonly processingTasks: ProcessingTaskService | null;
  readonly archive: Pick<ArchiveService, "status" | "build">;
}

interface CaptureFollowUpHost {
  readonly waitForCompletion: (
    itemId: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly waitForPdfUpload: (
    itemId: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly hasActiveFileDelivery: (itemId: string) => boolean;
  readonly ensureCompletion: (stored: StoredCapture) => Promise<void>;
  readonly write: (action: CaptureWrite) => Promise<StoredCapture>;
}

export class CaptureFollowUpCoordinator {
  private readonly logger = createLogger("capture-follow-up");
  private readonly stop = new AbortController();
  private readonly running = new Map<string, Promise<void>>();
  private readonly literatureLocks = new Map<string, Promise<void>>();
  private readonly fileWaiters = new Map<string, Set<() => void>>();
  private readonly fileWaitTimeoutMs: number;
  private readonly pollMs: number;
  private readonly maxPollMs: number;

  constructor(
    private readonly database: SqliteWorker,
    private readonly now: () => number,
    private readonly runtime: CaptureFollowUpRuntime | undefined,
    private readonly host: CaptureFollowUpHost,
    options?: {
      readonly fileWaitTimeoutMs?: number;
      readonly pollMs?: number;
      readonly maxPollMs?: number;
    },
  ) {
    this.fileWaitTimeoutMs =
      options?.fileWaitTimeoutMs ?? DEFAULT_FILE_WAIT_TIMEOUT_MS;
    this.pollMs = options?.pollMs ?? DEFAULT_POLL_MS;
    this.maxPollMs = Math.max(
      this.pollMs,
      options?.maxPollMs ?? DEFAULT_MAX_POLL_MS,
    );
  }

  notifyFileSettled(itemId: string): void {
    const waiters = this.fileWaiters.get(itemId);
    if (!waiters) return;
    this.fileWaiters.delete(itemId);
    for (const wake of waiters) wake();
  }

  schedule(
    stored: Pick<StoredCapture, "item_id" | "connection_id" | "follow_up">,
  ): void {
    if (
      this.stop.signal.aborted ||
      !hasPendingCaptureFollowUp(stored.follow_up) ||
      this.running.has(stored.item_id)
    )
      return;
    const task = Promise.resolve()
      .then(() => this.runItem(stored.item_id, stored.connection_id))
      .catch(() => undefined)
      .finally(() => {
        if (this.running.get(stored.item_id) === task)
          this.running.delete(stored.item_id);
      });
    this.running.set(stored.item_id, task);
  }

  recover(): void {
    if (this.stop.signal.aborted || !this.runtime) return;
    const key = "__recover__";
    if (this.running.has(key)) return;
    const task = Promise.resolve()
      .then(async () => {
        await new Promise<void>((r) => setImmediate(r));
        if (this.stop.signal.aborted) return;
        const res = await this.database.run<{
          ok: boolean;
          value: StoredCapture[];
        }>({
          kind: "capture_read",
          action: { op: "pending-follow-ups" },
        });
        if (!res.ok || this.stop.signal.aborted) return;
        for (const item of res.value) this.schedule(item);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.running.get(key) === task) this.running.delete(key);
      });
    this.running.set(key, task);
  }

  async close(): Promise<void> {
    this.stop.abort();
    for (const waiters of this.fileWaiters.values())
      for (const wake of waiters) wake();
    this.fileWaiters.clear();
    await Promise.allSettled([...this.running.values()]);
  }

  private async withLiteratureLock<T>(
    literatureId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.literatureLocks.get(literatureId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.catch(() => undefined).then(() => gate);
    this.literatureLocks.set(literatureId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.literatureLocks.get(literatureId) === tail)
        this.literatureLocks.delete(literatureId);
    }
  }

  private async withRecoverableRetry<T>(
    step: string,
    itemId: string,
    fn: () => Promise<T>,
  ): Promise<T | null> {
    for (let attempt = 0; attempt < MAX_STEP_ATTEMPTS; attempt++) {
      if (this.stop.signal.aborted) return null;
      try {
        return await fn();
      } catch (error) {
        if (this.stop.signal.aborted) return null;
        this.logger.warn("capture follow-up step failed; will retry", {
          item_id: itemId,
          step,
          attempt: attempt + 1,
          error: error instanceof Error ? error.message : String(error),
        });
        if (attempt + 1 >= MAX_STEP_ATTEMPTS) return null;
        await sleepAbortable(
          Math.min(this.pollMs * 2 ** attempt, this.maxPollMs),
          this.stop.signal,
        );
      }
    }
    return null;
  }

  private async readStored(
    itemId: string,
    connectionId: string,
  ): Promise<StoredCapture | null> {
    const res = await this.database.run<{
      ok: boolean;
      value: StoredCapture;
    }>({
      kind: "capture_read",
      action: { item_id: itemId, connection_id: connectionId },
    });
    return res.ok ? res.value : null;
  }

  private async readJobByKey(key: string): Promise<CaptureJobState | null> {
    const res = await this.database.run<{
      ok: boolean;
      value: CaptureJobState | null;
    }>({
      kind: "capture_read",
      action: { op: "job-by-key", idempotency_key: key },
    });
    return res.ok ? res.value : null;
  }

  private async readJobState(jobId: string): Promise<CaptureJobState | null> {
    const res = await this.database.run<{
      ok: boolean;
      value: CaptureJobState | null;
    }>({
      kind: "capture_read",
      action: { op: "job-state", job_id: jobId },
    });
    return res.ok ? res.value : null;
  }

  private async findActiveAcquireJob(
    literatureId: string,
  ): Promise<CaptureJobState | null> {
    const res = await this.database.run<{
      ok: boolean;
      value: CaptureJobState | null;
    }>({
      kind: "capture_read",
      action: { op: "active-acquire-job", literature_id: literatureId },
    });
    return res.ok ? res.value : null;
  }

  private async hasActiveArchiveJob(
    literatureId: string,
    excludeJobId: string | null = null,
  ): Promise<boolean> {
    const res = await this.database.run<{ ok: boolean; value: boolean }>({
      kind: "capture_read",
      action: {
        op: "active-archive-job",
        literature_id: literatureId,
        exclude_job_id: excludeJobId,
      },
    });
    return res.ok && res.value;
  }

  private async persist(
    itemId: string,
    connectionId: string,
    followUp: StoredCaptureFollowUp,
  ): Promise<StoredCaptureFollowUp> {
    if (this.stop.signal.aborted) return followUp;
    await this.host.write({
      op: "follow-up",
      item_id: itemId,
      connection_id: connectionId,
      follow_up: followUp,
    });
    return followUp;
  }

  private async ensureJobStarted(job: CaptureJobState): Promise<void> {
    if (
      job.status === "queued" &&
      !job.start_requested &&
      this.runtime?.processingTasks
    )
      await this.runtime.processingTasks.start(job.job_id);
  }

  private waitForFileEvent(itemId: string, ms: number): Promise<void> {
    const signal = this.stop.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiters = this.fileWaiters.get(itemId) ?? new Set<() => void>();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        waiters.delete(done);
        if (!waiters.size) this.fileWaiters.delete(itemId);
        resolve();
      };
      const timer = setTimeout(done, Math.max(10, ms));
      timer.unref?.();
      waiters.add(done);
      this.fileWaiters.set(itemId, waiters);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async waitForFileChannel(
    itemId: string,
    connectionId: string,
  ): Promise<StoredCapture | null> {
    const signal = this.stop.signal;
    while (!signal.aborted) {
      await this.host.waitForPdfUpload(itemId, signal);
      if (signal.aborted) return null;
      const stored = await this.readStored(itemId, connectionId);
      if (!stored) return null;
      if (
        !stored.file ||
        stored.file.status !== "pending" ||
        stored.batch_state !== "running"
      )
        return stored;
      const createdMs = Date.parse(stored.created_at);
      const elapsed = Number.isFinite(createdMs) ? this.now() - createdMs : 0;
      if (elapsed >= this.fileWaitTimeoutMs) {
        if (this.host.hasActiveFileDelivery(itemId)) {
          await this.host.waitForPdfUpload(itemId, signal);
          continue;
        }
        return stored;
      }
      const remaining = Math.min(
        this.fileWaitTimeoutMs - Math.max(0, elapsed),
        1000,
      );
      await this.waitForFileEvent(itemId, remaining);
    }
    return null;
  }

  private async waitForJobTerminal(
    jobId: string,
    literatureId: string,
    isOwnJob: boolean,
  ): Promise<void> {
    const signal = this.stop.signal;
    if (!this.runtime?.jobs) return;
    let delay = this.pollMs;
    let lastStatus: string | null = null;
    let triedStart = false;
    while (!signal.aborted) {
      const state = await this.readJobState(jobId);
      if (!state || TERMINAL_JOB_STATES.has(state.status)) return;
      if (state.status === "interrupted") {
        const facts = await this.database.currentFacts(literatureId);
        if (facts?.primary_asset !== null) return;
      }
      if (
        isOwnJob &&
        state.status === "queued" &&
        !state.start_requested &&
        !triedStart &&
        this.runtime.processingTasks
      ) {
        triedStart = true;
        await this.runtime.processingTasks.start(jobId).catch(() => undefined);
      }
      if (state.status === "paused" || state.status === "interrupted")
        delay = this.maxPollMs;
      else if (state.status === "running" && lastStatus !== "running")
        delay = this.pollMs;
      lastStatus = state.status;
      await sleepAbortable(delay, signal);
      delay = Math.min(delay * 2, this.maxPollMs);
    }
  }

  private async runAcquireStep(
    itemId: string,
    connectionId: string,
    literatureId: string,
    followUp: StoredCaptureFollowUp,
  ): Promise<StoredCaptureFollowUp | null> {
    return this.withRecoverableRetry("acquire_pdf", itemId, () =>
      this.withLiteratureLock(literatureId, async () => {
        const key = `web-capture-acquire:${itemId}`;
        const own = await this.readJobByKey(key);
        if (own) {
          await this.ensureJobStarted(own);
          return this.persist(itemId, connectionId, {
            ...followUp,
            acquire_pdf: "started",
            acquire_job_id: own.job_id,
          });
        }
        const facts = await this.database.currentFacts(literatureId);
        if (
          !facts ||
          facts.primary_asset !== null ||
          !this.runtime?.jobService ||
          !this.runtime.processingTasks
        )
          return this.persist(itemId, connectionId, {
            ...followUp,
            acquire_pdf: "skipped",
          });
        const active = await this.findActiveAcquireJob(literatureId);
        if (active)
          return this.persist(itemId, connectionId, {
            ...followUp,
            acquire_pdf: "skipped",
            acquire_job_id: active.job_id,
          });
        const job = await withActivity(
          { actor: followUp.actor, operation: "task-create" },
          async () => {
            const created = await this.runtime!.jobService!.create({
              target_kind: "selector",
              selector: {
                kind: "literatures",
                literature_ids: [parseLiteratureId(literatureId)],
              },
              goal: "pdf",
              policy_version: "workbench-v2",
              policy: {},
              idempotency_key: key,
            });
            const state = await this.readJobState(created.job_id);
            if (!state || (state.status === "queued" && !state.start_requested))
              await this.runtime!.processingTasks!.start(created.job_id);
            return created;
          },
        );
        return this.persist(itemId, connectionId, {
          ...followUp,
          acquire_pdf: "started",
          acquire_job_id: job.job_id,
        });
      }),
    );
  }

  private async runArchiveStep(
    itemId: string,
    connectionId: string,
    literatureId: string,
    followUp: StoredCaptureFollowUp,
  ): Promise<StoredCaptureFollowUp | null> {
    return this.withRecoverableRetry("archive", itemId, () =>
      this.withLiteratureLock(literatureId, async () => {
        const key = `web-capture-archive:${itemId}`;
        const own = await this.readJobByKey(key);
        if (own) {
          await this.ensureJobStarted(own);
          return this.persist(itemId, connectionId, {
            ...followUp,
            archive: "started",
            archive_job_id: own.job_id,
          });
        }
        const facts = await this.database.currentFacts(literatureId);
        if (!facts?.primary_asset || !this.runtime)
          return this.persist(itemId, connectionId, {
            ...followUp,
            archive: "skipped",
          });
        let status;
        try {
          status = await this.runtime.archive.status(
            literatureId,
            this.stop.signal,
          );
        } catch (error) {
          if (
            error instanceof Error &&
            (error as { code?: unknown }).code === "archive-literature-missing"
          )
            return this.persist(itemId, connectionId, {
              ...followUp,
              archive: "skipped",
            });
          throw error;
        }
        if (
          status.running ||
          status.status === "ARCHIVING" ||
          status.material_level === "proofread" ||
          status.text_level === "proofread" ||
          (await this.hasActiveArchiveJob(literatureId))
        )
          return this.persist(itemId, connectionId, {
            ...followUp,
            archive: "skipped",
          });
        const built = await withActivity(
          { actor: followUp.actor, operation: "archive" },
          () =>
            this.runtime!.archive.build(
              {
                schema_version: 2,
                selector: {
                  kind: "literatures",
                  literature_ids: [literatureId],
                },
                mode: "full",
                from_step: null,
                idempotency_key: key,
              },
              this.stop.signal,
            ),
        );
        return this.persist(itemId, connectionId, {
          ...followUp,
          archive: built.job ? "started" : "skipped",
          archive_job_id: built.job?.job_id ?? null,
        });
      }),
    );
  }

  private async runItem(itemId: string, connectionId: string): Promise<void> {
    await new Promise<void>((r) => setImmediate(r));
    const signal = this.stop.signal;
    if (signal.aborted) return;
    let stored = await this.readStored(itemId, connectionId);
    if (!stored || !hasPendingCaptureFollowUp(stored.follow_up)) return;

    // 1. Wait for this capture's metadata completion to end (or resume it after restart).
    if (isCaptureMetadataPending(stored) && stored.literature_id !== null) {
      await this.host.ensureCompletion(stored);
      await this.host.waitForCompletion(itemId, signal);
      if (signal.aborted) return;
      stored = await this.readStored(itemId, connectionId);
      if (!stored || !hasPendingCaptureFollowUp(stored.follow_up)) return;
    }

    // 2. Wait for the page PDF file channel to conclude (none, settled, closed, or timed out).
    stored = await this.waitForFileChannel(itemId, connectionId);
    if (
      signal.aborted ||
      !stored ||
      !hasPendingCaptureFollowUp(stored.follow_up)
    )
      return;

    // Re-check metadata completion in case completion ran concurrently with file delivery.
    if (isCaptureMetadataPending(stored) && stored.literature_id !== null) {
      await this.host.ensureCompletion(stored);
      await this.host.waitForCompletion(itemId, signal);
      if (signal.aborted) return;
      stored = await this.readStored(itemId, connectionId);
      if (!stored || !hasPendingCaptureFollowUp(stored.follow_up)) return;
    }

    let followUp = stored.follow_up!;
    if (!stored.literature_id) {
      await this.persist(itemId, connectionId, {
        ...followUp,
        acquire_pdf:
          followUp.acquire_pdf === "pending" ? "skipped" : followUp.acquire_pdf,
        archive: followUp.archive === "pending" ? "skipped" : followUp.archive,
      });
      return;
    }

    // 3. Schedule acquire_pdf if requested and still pending.
    if (followUp.acquire_pdf === "pending") {
      const next = await this.runAcquireStep(
        itemId,
        connectionId,
        stored.literature_id,
        followUp,
      );
      if (!next || signal.aborted) return;
      followUp = next;
    }

    // 4. If archive was requested, wait for acquire_pdf job (own or attached) before checking primary PDF.
    if (followUp.archive === "pending") {
      if (followUp.acquire_job_id) {
        await this.waitForJobTerminal(
          followUp.acquire_job_id,
          stored.literature_id,
          followUp.acquire_pdf === "started",
        );
        if (signal.aborted) return;
      }
      await this.runArchiveStep(
        itemId,
        connectionId,
        stored.literature_id,
        followUp,
      );
    }
  }
}
