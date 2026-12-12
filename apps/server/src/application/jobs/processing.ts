import { activityContext, withActivity } from "../../logging/activity.js";
import {
  isQuotaCategory,
  isQuotaExhaustedError,
  QuotaExhaustedError,
  type PortalQuotaClient,
  type PortalResourceGate,
  type QuotaCategory,
} from "../portal-gate.js";
import {
  canonicalJsonBytes,
  ContractValidationError,
  parseProcessingTaskRequest,
  sha256,
  summarizeLiteratureRecognition,
  summarizeOriginalTextBibliography,
  type LiteratureRecognizeResult,
  type OriginalTextBibliographyResult,
  type ProcessingOperation,
  type ProcessingTaskRequest,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type { ArchiveOrchestrator } from "../../archive/orchestrator.js";
import type { DocumentProcessingService } from "../../document/service.js";
import type { ArticleIdentityService } from "../../parsing/article-identity.js";
import type { ExecutionRepository } from "../../storage/execution/repository.js";
import {
  SqliteWorkerError,
  type ExecutionEvent,
  type ExecutionJobCursor,
  type ExecutionTarget,
} from "../../storage/sqlite/worker.js";
import { WriteAdmissionError } from "../../storage/write-admission.js";
import { SOURCE_RESULT_KINDS } from "../../storage/execution/source-result-events.js";
import {
  ExecutionQueue,
  QueueInterruptedError,
  QueuePausedError,
  QueueTargetFailureError,
  type ExecutionRunResult,
  type ExecutionTaskService,
} from "./service.js";

export class ProcessingTaskError extends Error {
  readonly retryable: boolean;
  readonly reason: string | undefined;
  constructor(
    readonly code: string,
    options?: {
      readonly retryable?: boolean;
      readonly reason?: string;
    },
  ) {
    super("processing task operation failed");
    this.name = "ProcessingTaskError";
    this.retryable = options?.retryable === true;
    this.reason = options?.reason;
  }
}
export interface ProcessingRuntime {
  readonly metadata?: {
    execute(
      request: import("@sciretriever/contracts").MetadataTaskRequest,
      signal: AbortSignal,
      jobId: string,
      targetId: string,
    ): Promise<Record<string, unknown>>;
  };
  readonly tags?: Pick<import("../../tags/service.js").TagService, "backfill">;
  readonly archive?: ArchiveOrchestrator;
  readonly processors?: {
    execute(
      value: unknown,
      signal?: AbortSignal,
    ): Promise<Record<string, unknown>>;
    finish(jobId: string, request: ProcessingTaskRequest): Promise<void>;
  };
  readonly documents: Pick<DocumentProcessingService, "parseDocuments">;
  readonly identity: Pick<ArticleIdentityService, "assess"> | null;
  readonly recognition?: {
    recognize(
      literatureId: string,
      signal: AbortSignal,
    ): Promise<LiteratureRecognizeResult>;
  };
  readonly originalTextBibliography?: {
    readOne(
      literatureId: string,
      signal: AbortSignal,
    ): Promise<OriginalTextBibliographyResult>;
  };
  readonly duplicates?: {
    runScan(
      jobId: string,
      signal: AbortSignal,
    ): Promise<import("../../literature/duplicates.js").DuplicateScanRunResult>;
  };
}
/** Recognition and original-text bibliography tasks carry their counts beside per-target results. */
function recognitionReport(selector: unknown, results: readonly unknown[]) {
  const request =
    selector && typeof selector === "object" && "request" in selector
      ? (selector.request as { operations?: unknown })
      : null;
  const operations = Array.isArray(request?.operations)
    ? (request.operations as { operation?: unknown }[])
    : [];
  if (!operations.length) return {};
  if (operations.every((o) => o?.operation === "read-bibliography-from-text")) {
    return {
      original_text_bibliography: summarizeOriginalTextBibliography(
        operations.length,
        results.flatMap((value) =>
          value &&
          typeof value === "object" &&
          "operation" in value &&
          value.operation === "read-bibliography-from-text" &&
          "result" in value
            ? [value.result as OriginalTextBibliographyResult]
            : [],
        ),
      ),
    };
  }
  if (operations.some((o) => o?.operation !== "recognize-literature"))
    return {};
  const recognitionResults = results.flatMap((value) =>
    value &&
    typeof value === "object" &&
    "operation" in value &&
    value.operation === "recognize-literature" &&
    "result" in value
      ? [value.result as LiteratureRecognizeResult]
      : [],
  );
  const originalTextResults = recognitionResults.flatMap((r) =>
    r.original_text ? [r.original_text] : [],
  );
  return {
    literature_recognition: summarizeLiteratureRecognition(
      operations.length,
      recognitionResults,
    ),
    ...(originalTextResults.length
      ? {
          original_text_bibliography: summarizeOriginalTextBibliography(
            originalTextResults.length,
            originalTextResults,
          ),
        }
      : {}),
  };
}
export async function processingEvents(
  repository: ExecutionRepository,
  jobId: string,
) {
  const events = [];
  let after = -1;
  for (;;) {
    const page = await repository.listEvents(jobId, after, 1000);
    events.push(
      ...page.filter(
        (e) =>
          !SOURCE_RESULT_KINDS.has(e.kind) &&
          e.kind !== "citation-source-cooldown" &&
          e.kind !== "citation-source-deferred",
      ),
    );
    if (page.length < 1000) return events;
    if (events.length >= 100000)
      throw new ProcessingTaskError("processing-result-budget");
    after = page.at(-1)!.sequence;
  }
}
export interface JobPauseInfo {
  readonly reason: string;
  readonly category: QuotaCategory | null;
}

function pauseControlInfo(
  event: ExecutionEvent,
): { readonly decided: true; readonly info: JobPauseInfo | null } | null {
  if (event.kind === "attempt-paused-for-assistance") {
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as Record<string, unknown>)
        : null;
    const failure =
      payload?.failure && typeof payload.failure === "object"
        ? (payload.failure as Record<string, unknown>)
        : null;
    const code = typeof failure?.code === "string" ? failure.code : null;
    const category = isQuotaCategory(payload?.category)
      ? payload.category
      : null;
    return { decided: true, info: code ? { reason: code, category } : null };
  }
  if (event.kind === "task-control-requested") {
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as Record<string, unknown>)
        : null;
    if (
      payload?.action === "pause" ||
      payload?.action === "resume" ||
      payload?.action === "retry"
    ) {
      return { decided: true, info: null };
    }
  }
  return null;
}

/**
 * Inspect whether a paused job was paused due to `quota-exhausted` (and for which
 * category) using a bounded reverse lookup without changing catalog schema (spec §11.3, B09).
 */
export async function inspectJobPauseInfo(
  repository: ExecutionRepository,
  jobId: string,
): Promise<JobPauseInfo | null> {
  if (typeof repository.latestPauseEvent === "function") {
    const event = await repository.latestPauseEvent(jobId);
    return event ? (pauseControlInfo(event)?.info ?? null) : null;
  }
  // Fallback for minimal mock repositories without latestPauseEvent: inspect the
  // newest page first if descending order is supported, otherwise stream forward
  // in O(1) memory without hitting processingEvents' 100k buffer limit.
  const first = await repository.listEvents(jobId, -1, 1000, "newest");
  if (first.length > 1 && first[0]!.sequence > first.at(-1)!.sequence) {
    for (const event of first) {
      const decision = pauseControlInfo(event);
      if (decision) return decision.info;
    }
    return null;
  }
  let latest: JobPauseInfo | null = null;
  let page = first;
  let after = -1;
  for (let pages = 0; pages < 10_000; pages++) {
    for (const event of page) {
      const decision = pauseControlInfo(event);
      if (decision) latest = decision.info;
    }
    if (page.length < 1000) return latest;
    const nextAfter = page.at(-1)!.sequence;
    if (nextAfter <= after) return latest;
    after = nextAfter;
    page = await repository.listEvents(jobId, after, 1000, "oldest");
  }
  return latest;
}

export async function readProcessingTask(
  repository: ExecutionRepository,
  jobId: string,
) {
  return (await readProcessingTaskWithEvents(repository, jobId, false)).task;
}

export async function readProcessingTaskWithEvents(
  repository: ExecutionRepository,
  jobId: string,
  withActivity: boolean,
) {
  const [job, progress] = await Promise.all([
    repository.getJob(jobId),
    repository.getJobProgress(jobId),
  ]);
  if (!job || !progress) throw new ProcessingTaskError("processing-not-found");
  const targets = await repository.listTargets(jobId, 10000, true);
  const result = await repository.taskDetailEvents(jobId, withActivity);
  if (result.status !== "ok") {
    if (result.status === "invalid-source") throw new ContractValidationError();
    throw new ProcessingTaskError(
      result.status === "not-found"
        ? "processing-not-found"
        : "processing-result-budget",
    );
  }
  const {
    processing,
    source_results,
    acquisition,
    technical,
    citation_cooldowns,
  } = result.detail;
  const events = processing.events;
  const pauseInfo =
    job.status === "paused"
      ? await inspectJobPauseInfo(repository, jobId)
      : null;
  const task = {
    job,
    progress,
    ...(pauseInfo
      ? {
          pause_reason: pauseInfo.reason,
          ...(pauseInfo.category ? { pause_category: pauseInfo.category } : {}),
        }
      : {}),
    start_requested: events.some(
      (event) => event.kind === "task-start-requested",
    ),
    targets,
    source_results,
    archive: {
      schema_version: 2,
      steps: [
        ...new Map(
          events
            .filter((e) => e.kind === "archive-progress")
            .map((e) => {
              const p = e.payload as { attempt_id: string };
              return [p.attempt_id, e.payload];
            }),
        ).values(),
      ],
      events_truncated: processing.first_sequence !== null,
      next_event_cursor: processing.first_sequence,
    },
    results: events
      .filter((e) => e.kind === "processing-result")
      .map((e) => e.payload),
    ...recognitionReport(
      job.selector,
      events
        .filter((e) => e.kind === "processing-result")
        .map((e) => e.payload),
    ),
    partial_results: events
      .filter((e) => e.kind === "processing-partial-result")
      .map((e) => e.payload),
    collections: events
      .filter((e) => e.kind === "processor-collection")
      .map((e) => e.payload),
    skipped: events
      .filter(
        (e) =>
          e.kind === "attempt-skipped" || e.kind === "target-budget-exhausted",
      )
      .map((e) => e.payload),
    failures: events
      .filter(
        (e) =>
          e.kind === "attempt-failed" ||
          e.kind === "attempt-interrupted" ||
          e.kind === "processing-runtime-failed" ||
          ([
            "attempt-skipped",
            "attempt-paused-for-assistance",
            "attempt-retry-scheduled",
            "target-budget-exhausted",
          ].includes(e.kind) &&
            hasFailure(e.payload) &&
            !(
              e.kind === "attempt-paused-for-assistance" &&
              isQuotaExhaustedFailure(e.payload)
            )),
      )
      .map((e) => e.payload),
  };
  return { task, acquisition, technical, citation_cooldowns };
}

function hasFailure(payload: unknown): boolean {
  return (
    !!payload &&
    typeof payload === "object" &&
    "failure" in payload &&
    payload.failure !== null &&
    payload.failure !== undefined
  );
}

function isQuotaExhaustedFailure(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || !("failure" in payload))
    return false;
  const failure = payload.failure;
  return (
    !!failure &&
    typeof failure === "object" &&
    "code" in failure &&
    failure.code === "quota-exhausted"
  );
}

export async function processingJobId(key: string) {
  return `processing-${(await sha256(canonicalJsonBytes({ idempotency_key: key }))).slice(0, 32)}`;
}

/** Default parallel paper limits for archive lane 1 and lane 2 (spec 6.5). */
export const ARCHIVE_LANE_CONCURRENCY: {
  readonly lane1: number;
  readonly lane2: number;
} = Object.freeze({
  lane1: 4,
  lane2: 4,
});
/** Durable per-target event marking archive lane 1 publication in execution_events. */
export const ARCHIVE_LANE1_PUBLISHED_EVENT = "archive-lane1-published" as const;

type ArchiveLane2State =
  | { readonly kind: "translate-only" }
  | {
      readonly kind: "archive";
      readonly vocabularyBefore: number;
      readonly runId?: string;
    };

/** Typed product operations on the existing durable queue; no second execution store. */
export class ProcessingTaskService {
  private readonly running = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly promise: Promise<readonly ExecutionRunResult[]>;
    }
  >();
  private stopped = false;
  private readonly waiting = new Set<string>();
  private readonly backgroundFailures = new Map<string, string>();
  private readonly unsubscribeQuotaAvailable: (() => void) | undefined;
  private resumeChain: Promise<void> = Promise.resolve();
  constructor(
    private readonly repository: ExecutionRepository,
    private readonly queue: ExecutionQueue,
    private readonly runtime: ProcessingRuntime,
    private readonly legacy: Pick<ExecutionTaskService, "runJob"> | null,
    private readonly bootId: string,
    private readonly maxConcurrent = ARCHIVE_LANE_CONCURRENCY.lane1,
    private readonly archiveLane2Concurrent = ARCHIVE_LANE_CONCURRENCY.lane2,
    private readonly portalGate?: PortalResourceGate,
    private readonly portalQuota?: {
      readonly client: PortalQuotaClient;
      readonly services: {
        readonly agents: "account" | "system";
        readonly parsing: "account" | "system";
      };
      readonly isWorkShared?: (
        work: import("../../configuration/owner.js").ModelWork,
      ) => boolean;
      readonly isParsingShared?: () => boolean;
    },
  ) {
    if (
      !Number.isSafeInteger(maxConcurrent) ||
      maxConcurrent < 1 ||
      maxConcurrent > 100 ||
      !Number.isSafeInteger(archiveLane2Concurrent) ||
      archiveLane2Concurrent < 1 ||
      archiveLane2Concurrent > 100
    )
      throw new TypeError("processing concurrency is invalid");
    if (this.portalQuota) {
      this.unsubscribeQuotaAvailable = this.portalQuota.client.onQuotaAvailable(
        (category) => {
          void this.resumeQuotaPaused(category).catch(() => undefined);
        },
      );
    }
  }

  async submit(value: unknown) {
    if (this.stopped) throw new ProcessingTaskError("processing-closed");
    const request = await parseProcessingTaskRequest(value);
    const jobId = await processingJobId(request.idempotency_key);
    const selector = { schema_version: 3, request };
    const existing = async () => {
      const saved = await this.repository.getJob(jobId);
      if (
        saved &&
        (saved.idempotency_key !== request.idempotency_key ||
          (saved.policy_version !== "processing-v1" &&
            saved.policy_version !== "processing-v2") ||
          !Buffer.from(canonicalJsonBytes(saved.selector)).equals(
            Buffer.from(canonicalJsonBytes(selector)),
          ))
      )
        throw new ProcessingTaskError("processing-idempotency-conflict");
      return saved;
    };
    const saved = await existing();
    if (saved) return saved;
    const targets: ExecutionTarget[] = request.operations.map(
      (operation, ordinal) => ({
        job_id: jobId,
        target_id: `${jobId}:${ordinal}`,
        ordinal,
        literature_id:
          "literature_id" in operation.request
            ? operation.request.literature_id
            : null,
        version_role: null,
        stage: "queued",
        disposition: "pending",
        next_eligible_at: null,
      }),
    );
    try {
      return await this.repository.createJob({
        job_id: jobId,
        idempotency_key: request.idempotency_key,
        target_kind: "selector",
        selector,
        targets,
        policy_version: "processing-v2",
        policy: { max_retries: 0, max_attempts: 100000 },
      });
    } catch (error) {
      // A concurrent identical submit may have created and started the job.
      // Return its existing targets rather than attempting to reset their state.
      const raced = await existing();
      if (raced) return raced;
      throw error;
    }
  }
  async read(jobId: string) {
    return {
      ...(await readProcessingTask(this.repository, jobId)),
      runtime_failure: this.backgroundFailures.get(jobId) ?? null,
    };
  }
  async start(
    jobId: string,
    intent: "start" | "resume" | "retry" = "start",
  ): Promise<boolean> {
    if (this.stopped) throw new ProcessingTaskError("processing-closed");
    if (intent === "start") {
      const job = await this.repository.requestStart(jobId);
      if (!job || !["queued", "running"].includes(job.status)) return false;
      // An accepted request remains durable if shutdown begins during its write.
      if (this.stopped) return false;
    }
    return this.admit(jobId, true);
  }
  /** Called only while startup owns the execution runtime, after crash recovery. */
  async restoreRequested() {
    for (const jobId of await this.repository.listRequestedJobs())
      this.waiting.add(jobId);
    this.drainWaiting();
    if (this.portalQuota) {
      await this.resumeQuotaPaused().catch(() => undefined);
    }
  }

  /**
   * Automatically resume tasks paused with `quota-exhausted` once quota becomes
   * available again (spec 10-accounts.md §11.3).
   */
  resumeQuotaPaused(category?: QuotaCategory): Promise<number> {
    const run = this.resumeChain.then(() =>
      this.resumeQuotaPausedSerialized(category),
    );
    this.resumeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async resumeQuotaPausedSerialized(
    category?: QuotaCategory,
  ): Promise<number> {
    if (this.stopped) return 0;
    let resumed = 0;
    let before: ExecutionJobCursor | null = null;
    const seen = new Set<string>();
    for (;;) {
      if (this.stopped) break;
      const pausedJobs = await this.repository.listJobs(
        1000,
        "newest",
        before,
        ["paused"],
      );
      for (const job of pausedJobs) {
        if (this.stopped) break;
        if (seen.has(job.job_id)) continue;
        seen.add(job.job_id);
        if (this.running.has(job.job_id)) continue;
        try {
          const pauseInfo = await inspectJobPauseInfo(
            this.repository,
            job.job_id,
          );
          if (!pauseInfo || pauseInfo.reason !== "quota-exhausted") continue;
          if (category && pauseInfo.category && pauseInfo.category !== category)
            continue;
          const targetCategory = pauseInfo.category ?? category;
          const needsCategoryQuota =
            targetCategory === "parsing"
              ? this.portalQuota?.isParsingShared
                ? this.portalQuota.isParsingShared()
                : this.portalQuota?.services.parsing === "system"
              : targetCategory === "agents"
                ? this.portalQuota?.services.agents === "system" ||
                  (this.portalQuota?.isWorkShared !== undefined &&
                    (
                      [
                        "analyze",
                        "proofread",
                        "tags",
                        "tag_consolidation",
                        "tag_backfill",
                      ] as const
                    ).some((w) => this.portalQuota!.isWorkShared!(w)))
                : false;
          if (targetCategory && this.portalQuota && needsCategoryQuota) {
            const check =
              await this.portalQuota.client.checkQuota(targetCategory);
            if (!check.allowed) continue;
          }
          await this.control(job.job_id, "resume");
          await this.start(job.job_id, "resume");
          resumed++;
        } catch {
          // One unreadable/failing paused job must not abort resuming other quota-paused jobs (B09).
        }
      }
      if (pausedJobs.length < 1000) break;
      const last = pausedJobs.at(-1)!;
      const nextBefore: ExecutionJobCursor = {
        timestamp: last.created_at,
        job_id: last.job_id,
      };
      if (
        before !== null &&
        before.timestamp === nextBefore.timestamp &&
        before.job_id === nextBefore.job_id
      )
        break;
      before = nextBefore;
    }
    return resumed;
  }

  private async assertQuota(
    category: QuotaCategory,
    signal?: AbortSignal,
    work?: import("../../configuration/owner.js").ModelWork,
  ): Promise<void> {
    if (!this.portalQuota) return;
    if (category === "parsing") {
      const usesShared = this.portalQuota.isParsingShared
        ? this.portalQuota.isParsingShared()
        : this.portalQuota.services.parsing === "system";
      if (!usesShared) return;
    } else if (work && this.portalQuota.isWorkShared) {
      if (!this.portalQuota.isWorkShared(work)) return;
    } else if (this.portalQuota.services[category] !== "system") {
      return;
    }
    const check = await this.portalQuota.client.checkQuota(category, signal);
    if (!check.allowed) {
      throw new QuotaExhaustedError(category, check.used, check.limit);
    }
  }
  private drainWaiting() {
    if (this.stopped) return;
    for (const jobId of this.waiting) {
      if (this.running.size >= this.maxConcurrent) break;
      this.admit(jobId, true);
    }
  }
  private admit(jobId: string, enqueue: boolean): boolean {
    // Admission happens synchronously, before the first awaited repository read.
    if (this.stopped) throw new ProcessingTaskError("processing-closed");
    if (this.running.has(jobId)) return true;
    if (this.running.size >= this.maxConcurrent) {
      if (enqueue) this.waiting.add(jobId);
      return false;
    }
    this.waiting.delete(jobId);
    this.backgroundFailures.delete(jobId);
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => this.execute(jobId, controller.signal))
      .catch(async (error: unknown) => {
        const ownedElsewhere =
          error instanceof ProcessingTaskError &&
          error.code === "processing-runtime-owned";
        const code = ownedElsewhere
          ? "processing-runtime-owned"
          : "processing-runtime-failed";
        // Ordinary product failures are settled by the queue. Preserve an outer
        // scheduler/storage failure separately, without serializing raw exceptions.
        this.backgroundFailures.set(jobId, code);
        if (await this.repository.getJobStatus(jobId)) {
          await this.repository.appendEvent({
            event_id: `event-${randomUUID()}`,
            job_id: jobId,
            sequence: -1,
            kind: "processing-runtime-failed",
            payload: { code },
            created_at: new Date().toISOString(),
          });
          // A different runtime may own this job. Report the refused launch
          // durably without changing its active state.
          if (!ownedElsewhere)
            await this.repository.updateJobIfActive(jobId, "interrupted");
        }
        throw error;
      })
      .finally(() => {
        this.running.delete(jobId);
        this.drainWaiting();
      });
    this.running.set(jobId, { controller, promise });
    // Observe detached rejection even if the store itself failed before recording it.
    void promise.catch((error: unknown) => {
      this.backgroundFailures.set(
        jobId,
        error instanceof ProcessingTaskError
          ? error.code
          : "processing-runtime-failed",
      );
    });
    return true;
  }
  async run(jobId: string, signal?: AbortSignal) {
    await this.runResults(jobId, signal);
    return this.read(jobId);
  }
  /** Preserve the established completion CLI result shape while sharing execution ownership. */
  async runResults(jobId: string, signal?: AbortSignal) {
    if (signal?.aborted) throw new ProcessingTaskError("processing-cancelled");
    if (!this.admit(jobId, false))
      throw new ProcessingTaskError("processing-capacity");
    const active = this.running.get(jobId)!;
    const abort = () => active.controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      return await active.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  async control(
    jobId: string,
    action: "pause" | "cancel" | "resume" | "retry",
  ) {
    await this.repository.appendEvent({
      event_id: `event-${randomUUID()}`,
      job_id: jobId,
      sequence: -1,
      kind: "task-control-requested",
      payload: { action, actor: activityContext().actor },
      created_at: new Date().toISOString(),
    });
    if (action === "pause" || action === "cancel") {
      this.waiting.delete(jobId);
      try {
        if (action === "pause") await this.queue.pause(jobId);
        else await this.queue.cancel(jobId);
      } catch (error) {
        if (
          error instanceof SqliteWorkerError &&
          error.code === "execution-job-terminal"
        )
          throw new ProcessingTaskError("processing-terminal");
        throw error;
      }
      const active = this.running.get(jobId);
      active?.controller.abort();
      if (active) await active.promise;
      return this.read(jobId);
    }
    if (this.running.has(jobId))
      throw new ProcessingTaskError("processing-busy");
    const status = await this.repository.getJobStatus(jobId);
    if (!status) throw new ProcessingTaskError("processing-not-found");
    if (status === "running") throw new ProcessingTaskError("processing-busy");
    const retrySkipped: string[] = [];
    if (action === "retry") {
      let afterOrdinal = -1;
      for (;;) {
        const page = await this.repository.listTargetsPage(jobId, {
          afterOrdinal,
          limit: 1000,
          stage: "skipped",
        });
        for (const target of page) {
          const latest = await this.repository.getLatestTargetAttemptEvent(
            jobId,
            target.target_id,
          );
          if (
            latest &&
            latest.kind === "attempt-skipped" &&
            latest.payload &&
            typeof latest.payload === "object" &&
            hasFailure(latest.payload) &&
            !["already-satisfied", "manual-pdf-required"].includes(
              String(
                (latest.payload as Record<string, unknown>).skipped_reason,
              ),
            )
          )
            retrySkipped.push(target.target_id);
        }
        if (page.length < 1000) break;
        afterOrdinal = page.at(-1)!.ordinal;
      }
    }
    if (
      status === "cancelled" ||
      (status === "completed" && retrySkipped.length === 0)
    )
      throw new ProcessingTaskError("processing-terminal");
    for (const stage of action === "retry"
      ? (["interrupted", "failed"] as const)
      : (["interrupted"] as const)) {
      let afterOrdinal = -1;
      for (;;) {
        const page = await this.repository.listTargetsPage(jobId, {
          afterOrdinal,
          limit: 1000,
          stage,
        });
        for (const target of page)
          await this.repository.updateTarget(
            target.target_id,
            "queued",
            "pending",
          );
        if (page.length < 1000) break;
        afterOrdinal = page.at(-1)!.ordinal;
      }
    }
    for (const targetId of retrySkipped)
      await this.repository.updateTarget(targetId, "queued", "pending");
    await this.queue.resume(jobId);
    return this.read(jobId);
  }
  async close() {
    this.stopped = true;
    this.unsubscribeQuotaAvailable?.();
    this.waiting.clear();
    for (const active of this.running.values()) active.controller.abort();
    await Promise.allSettled([...this.running.values()].map((v) => v.promise));
  }
  private async execute(jobId: string, signal: AbortSignal) {
    let admitted = false;
    try {
      return await this.repository.withRuntime(() => {
        admitted = true;
        return this.repository.withOrigin(jobId, () =>
          this.executeControlled(jobId, signal),
        );
      });
    } catch (error) {
      if (
        !admitted &&
        error instanceof WriteAdmissionError &&
        error.code === "write-admission-conflict"
      )
        throw new ProcessingTaskError("processing-runtime-owned");
      throw error;
    }
  }
  private async executeControlled(jobId: string, signal: AbortSignal) {
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      void this.repository
        .getJobStatus(jobId)
        .then(
          (status) => {
            if (!status || ["paused", "cancelled"].includes(status))
              controller.abort();
          },
          () => controller.abort(),
        )
        .finally(() => {
          polling = false;
        });
    }, 500);
    try {
      return await this.executeOwned(jobId, active);
    } finally {
      clearInterval(timer);
    }
  }
  private async recordLane1Published(
    jobId: string,
    targetId: string,
    literatureId: string,
  ): Promise<void> {
    const eventId = `${targetId}:${ARCHIVE_LANE1_PUBLISHED_EVENT}`;
    if (await this.repository.getEvent(jobId, eventId)) return;
    await this.repository.appendEvent({
      event_id: eventId,
      job_id: jobId,
      sequence: -1,
      kind: ARCHIVE_LANE1_PUBLISHED_EVENT,
      payload: {
        target_id: targetId,
        literature_id: literatureId,
      },
      created_at: new Date().toISOString(),
    });
  }

  private async settleOperationResult(
    jobId: string,
    targetId: string,
    operation: ProcessingOperation,
    result: Record<string, unknown>,
  ): Promise<"completed" | "skipped"> {
    const resultId = `${targetId}:result`;
    if (
      operation.operation === "parse-documents" &&
      Array.isArray(result.profiles) &&
      result.profiles.some((p) => p.status === "failed")
    ) {
      await this.repository.appendEvent({
        event_id: `parse-partial:${randomUUID()}`,
        job_id: jobId,
        sequence: -1,
        kind: "processing-partial-result",
        payload: {
          target_id: targetId,
          operation: operation.operation,
          result,
        },
        created_at: new Date().toISOString(),
      });
      throw new ProcessingTaskError("parser-partial-failure");
    }
    if (
      operation.operation === "build-archive" &&
      result.outcome === "failed"
    ) {
      await this.repository.appendEvent({
        event_id: `archive-partial:${randomUUID()}`,
        job_id: jobId,
        sequence: -1,
        kind: "processing-partial-result",
        payload: {
          target_id: targetId,
          operation: operation.operation,
          result,
        },
        created_at: new Date().toISOString(),
      });
      const archiveIssues = Array.isArray(result.issues)
        ? (result.issues as ReadonlyArray<{
            readonly step?: unknown;
            readonly affects_readiness?: unknown;
            readonly resolution?: unknown;
            readonly detail?: {
              readonly stop?: {
                readonly code?: unknown;
                readonly retryable?: unknown;
              };
            };
          }>)
        : [];
      const unresolved = archiveIssues.filter(
        (issue) => issue.resolution === null,
      );
      const blocking = unresolved.filter(
        (issue) => issue.affects_readiness === true,
      );
      const relevant = blocking.length > 0 ? blocking : unresolved;
      const stops = relevant
        .map((issue) => ({
          step: typeof issue.step === "string" ? issue.step : null,
          code:
            typeof issue.detail?.stop?.code === "string"
              ? issue.detail.stop.code
              : null,
          retryable: issue.detail?.stop?.retryable === true,
        }))
        .filter((entry) => entry.code !== null);
      const retryable = stops.some((entry) => entry.retryable);
      const firstStop = stops[0];
      const reason = firstStop
        ? firstStop.step
          ? `Archive build failed at ${firstStop.step} (${firstStop.code}).`
          : `Archive build failed (${firstStop.code}).`
        : undefined;
      throw new ProcessingTaskError("archive-failed", {
        retryable,
        ...(reason ? { reason } : {}),
      });
    }
    const disposition =
      ["blocked", "needs-parse", "needs-pdf", "excluded"].includes(
        String(result.outcome),
      ) ||
      // A translation on request that had nothing to do (spec 9.6.1).
      (operation.operation === "build-archive" &&
        ["skipped", "translation-needs-proofread", "archive-busy"].includes(
          String(result.outcome),
        )) ||
      ((operation.operation === "recognize-literature" ||
        operation.operation === "read-bibliography-from-text") &&
        result.outcome === "skipped")
        ? ("skipped" as const)
        : ("completed" as const);
    await this.repository.appendEvent({
      event_id: resultId,
      job_id: jobId,
      sequence: -1,
      kind: "processing-result",
      payload: {
        target_id: targetId,
        operation: operation.operation,
        result,
        disposition,
      },
      created_at: new Date().toISOString(),
    });
    return disposition;
  }

  private translateTargetError(error: unknown, active: AbortSignal): never {
    if (error instanceof QueuePausedError) throw error;
    if (isQuotaExhaustedError(error)) {
      throw new QueuePausedError(
        {
          code: "quota-exhausted",
          reason:
            error.category === "parsing"
              ? "Monthly parsing quota has been exhausted."
              : "Monthly agents quota has been exhausted.",
          action:
            "The task will resume automatically when an administrator increases the quota or the next month begins.",
          retryable: true,
        },
        { category: error.category },
      );
    }
    if (active.aborted) throw new QueueInterruptedError();
    if (error instanceof QueueTargetFailureError) throw error;
    const code =
      error &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "string" &&
      /^[a-z][a-z0-9-]{1,95}$/u.test(error.code)
        ? error.code
        : "processing-failed";
    const unconfigured = [
      "knowledge-unconfigured",
      "agent-role-unconfigured",
      "agent-unconfigured",
      "agent-configuration",
    ].includes(code);
    throw new QueueTargetFailureError({
      code,
      reason:
        error instanceof ProcessingTaskError && error.reason
          ? error.reason
          : error &&
              typeof error === "object" &&
              "reason" in error &&
              typeof error.reason === "string" &&
              /^agent-[a-z-]{1,56}$/u.test(error.reason)
            ? error.reason
            : unconfigured
              ? "The analysis model binding is missing or unavailable."
              : "The requested product operation did not complete.",
      action: unconfigured
        ? "Configure the analysis model, restart the service, then explicitly retry the task."
        : "Read the failure and retained artifacts before explicitly retrying.",
      retryable: !!(
        error &&
        typeof error === "object" &&
        "retryable" in error &&
        error.retryable === true
      ),
    });
  }

  private async executeOwned(jobId: string, signal: AbortSignal) {
    const job = await this.repository.getJob(jobId);
    if (!job) throw new ProcessingTaskError("processing-not-found");
    const snapshot = job.selector as {
      schema_version?: unknown;
      request?: unknown;
    };
    if (snapshot?.schema_version !== 3) {
      if (!this.legacy) throw new ProcessingTaskError("processing-unavailable");
      return this.legacy.runJob(jobId, { signal, boot_id: this.bootId });
    }
    const request = await parseProcessingTaskRequest(snapshot.request);
    const hasArchive = request.operations.some(
      (o) => o.operation === "build-archive",
    );
    const stageForTarget = (target: ExecutionTarget) =>
      request.operations[target.ordinal]?.operation === "parse-documents"
        ? ("parsing" as const)
        : [
              "assess-article-identity",
              "acquire-metadata",
              "recognize-literature",
              "read-bibliography-from-text",
              "duplicate-scan",
            ].includes(request.operations[target.ordinal]!.operation)
          ? ("literature" as const)
          : ("analysis" as const);
    if (hasArchive)
      await this.runtime.archive?.beginBatch(jobId, this.repository);
    let results: readonly ExecutionRunResult[];
    try {
      if (hasArchive) {
        results = await this.queue.runTwoLane<ArchiveLane2State>(
          jobId,
          {
            classify: async (target, active) => {
              const resultId = `${target.target_id}:result`;
              const saved = await this.repository.getEvent(jobId, resultId);
              if (saved)
                return {
                  route: "settled",
                  disposition:
                    (saved.payload as { disposition?: unknown }).disposition ===
                    "skipped"
                      ? "skipped"
                      : "completed",
                };
              const operation = request.operations[target.ordinal];
              if (
                !operation ||
                target.target_id !== `${jobId}:${target.ordinal}`
              )
                throw new ProcessingTaskError("processing-snapshot-invalid");
              if (operation.operation !== "build-archive")
                return { route: "lane1" };
              try {
                if (active.aborted) throw new QueueInterruptedError();
                if (!this.runtime.archive)
                  throw new ProcessingTaskError("archive-unavailable");
                if (operation.request.translate_only) {
                  return {
                    route: "lane2",
                    state: { kind: "translate-only" },
                  };
                }
                const publishedEventId = `${target.target_id}:${ARCHIVE_LANE1_PUBLISHED_EVENT}`;
                const alreadyPublishedInJob = Boolean(
                  await this.repository.getEvent(jobId, publishedEventId),
                );
                const resumeCheck =
                  await this.runtime.archive.checkLane1Complete(
                    operation.request,
                    active,
                    alreadyPublishedInJob,
                  );
                if (!resumeCheck.complete) return { route: "lane1" };
                if (!alreadyPublishedInJob) {
                  await this.recordLane1Published(
                    jobId,
                    target.target_id,
                    operation.request.literature_id,
                  );
                }
                if (resumeCheck.needsLane2) {
                  return {
                    route: "lane2",
                    state: {
                      kind: "archive",
                      vocabularyBefore: resumeCheck.vocabularyBefore,
                    },
                  };
                }
                const result = await this.runtime.archive.summarize(
                  operation.request.literature_id,
                  resumeCheck.vocabularyBefore,
                );
                const disposition = await this.settleOperationResult(
                  jobId,
                  target.target_id,
                  operation,
                  result,
                );
                return { route: "settled", disposition };
              } catch (error) {
                this.translateTargetError(error, active);
              }
            },
            runLane1: async (target, active) => {
              const operation = request.operations[target.ordinal];
              if (
                !operation ||
                target.target_id !== `${jobId}:${target.ordinal}`
              )
                throw new ProcessingTaskError("processing-snapshot-invalid");
              try {
                if (active.aborted) throw new QueueInterruptedError();
                if (operation.operation !== "build-archive") {
                  const result = await this.perform(
                    operation,
                    active,
                    jobId,
                    target.target_id,
                  );
                  const disposition = await this.settleOperationResult(
                    jobId,
                    target.target_id,
                    operation,
                    result,
                  );
                  return { next: "done", disposition };
                }
                if (!this.runtime.archive)
                  throw new ProcessingTaskError("archive-unavailable");
                const lane1Lease = this.portalGate
                  ? await this.portalGate.acquire("lane1", active)
                  : null;
                let lane1: Awaited<
                  ReturnType<
                    NonNullable<ProcessingRuntime["archive"]>["buildLane1"]
                  >
                >;
                try {
                  lane1 = await withActivity(
                    {
                      operation: "build-archive",
                      target_id: target.target_id,
                      literature_id: operation.request.literature_id,
                    },
                    () =>
                      this.runtime.archive!.buildLane1(
                        operation.request,
                        active,
                        jobId,
                      ),
                  );
                } finally {
                  lane1Lease?.release();
                }
                if (lane1.kind === "done") {
                  if (lane1.published) {
                    await this.recordLane1Published(
                      jobId,
                      target.target_id,
                      operation.request.literature_id,
                    );
                  }
                  const disposition = await this.settleOperationResult(
                    jobId,
                    target.target_id,
                    operation,
                    lane1.result,
                  );
                  return { next: "done", disposition };
                }
                await this.recordLane1Published(
                  jobId,
                  target.target_id,
                  operation.request.literature_id,
                );
                return {
                  next: "lane2",
                  state: {
                    kind: "archive",
                    vocabularyBefore: lane1.vocabularyBefore,
                    runId: lane1.runId,
                  },
                };
              } catch (error) {
                this.translateTargetError(error, active);
              }
            },
            runLane2: async (target, state, active) => {
              const operation = request.operations[target.ordinal];
              if (
                !operation ||
                operation.operation !== "build-archive" ||
                target.target_id !== `${jobId}:${target.ordinal}`
              )
                throw new ProcessingTaskError("processing-snapshot-invalid");
              try {
                if (active.aborted) throw new QueueInterruptedError();
                if (!this.runtime.archive)
                  throw new ProcessingTaskError("archive-unavailable");
                const lane2Lease = this.portalGate
                  ? await this.portalGate.acquire("lane2", active)
                  : null;
                let result: Record<string, unknown>;
                try {
                  result = await withActivity(
                    {
                      operation: "build-archive",
                      target_id: target.target_id,
                      literature_id: operation.request.literature_id,
                    },
                    () =>
                      state.kind === "translate-only"
                        ? this.runtime.archive!.build(
                            operation.request,
                            active,
                            jobId,
                          )
                        : this.runtime.archive!.buildLane2(
                            operation.request,
                            state.vocabularyBefore,
                            active,
                            jobId,
                            state.runId,
                          ),
                  );
                } finally {
                  lane2Lease?.release();
                }
                return await this.settleOperationResult(
                  jobId,
                  target.target_id,
                  operation,
                  result,
                );
              } catch (error) {
                this.translateTargetError(error, active);
              }
            },
          },
          {
            signal,
            lane1_concurrency: this.maxConcurrent,
            lane2_concurrency: this.archiveLane2Concurrent,
            boot_id: this.bootId,
            workspace_id: `processing:${jobId}`,
            max_retries: 0,
            max_targets: request.operations.length,
            stage_for_target: stageForTarget,
          },
        );
      } else {
        results = await this.queue.runUntilIdle(
          jobId,
          async (target, active) => {
            const resultId = `${target.target_id}:result`;
            // The immutable operation receipt wins even if the process died before marking its attempt complete.
            const saved = await this.repository.getEvent(jobId, resultId);
            if (saved)
              return (saved.payload as { disposition?: unknown })
                .disposition === "skipped"
                ? "skipped"
                : "completed";
            const operation = request.operations[target.ordinal];
            if (!operation || target.target_id !== `${jobId}:${target.ordinal}`)
              throw new ProcessingTaskError("processing-snapshot-invalid");
            try {
              if (active.aborted) throw new QueueInterruptedError();
              const result = await this.perform(
                operation,
                active,
                jobId,
                target.target_id,
              );
              return await this.settleOperationResult(
                jobId,
                target.target_id,
                operation,
                result,
              );
            } catch (error) {
              this.translateTargetError(error, active);
            }
          },
          {
            signal,
            concurrency: 1,
            boot_id: this.bootId,
            workspace_id: `processing:${jobId}`,
            max_retries: 0,
            max_targets: request.operations.length,
            stage_for_target: stageForTarget,
          },
        );
      }
    } finally {
      if (hasArchive) {
        const currentStatus = await this.repository.getJobStatus(jobId);
        if (currentStatus !== "paused") {
          await this.runtime.archive?.finish(jobId, this.repository);
        }
      }
    }
    if (request.schema_version === 2) {
      const currentStatus = await this.repository.getJobStatus(jobId);
      if (currentStatus !== "paused") {
        if (!this.runtime.processors)
          throw new ProcessingTaskError("processor-unavailable");
        await this.runtime.processors.finish(jobId, request);
      }
    }
    return results;
  }
  private async perform(
    operation: ProcessingOperation,
    signal: AbortSignal,
    jobId: string,
    targetId: string,
  ): Promise<Record<string, unknown>> {
    const input =
      operation.operation === "run-processor" &&
      operation.request.inputs.length === 1
        ? operation.request.inputs[0]
        : null;
    const literature =
      "literature_id" in operation.request
        ? String(operation.request.literature_id)
        : input?.kind === "archive-document"
          ? input.literature_id
          : undefined;
    return withActivity(
      {
        operation: operation.operation,
        target_id: targetId,
        ...(literature ? { literature_id: literature } : {}),
      },
      async () => {
        switch (operation.operation) {
          case "acquire-metadata": {
            if (!this.runtime.metadata)
              throw new ProcessingTaskError("metadata-unavailable");
            const result = await this.runtime.metadata.execute(
              operation.request,
              signal,
              jobId,
              targetId,
            );
            if (result.status === "INTERRUPTED")
              throw new QueueInterruptedError();
            if (result.status === "FAILED") {
              await this.repository.appendEvent({
                event_id: randomUUID(),
                job_id: jobId,
                sequence: -1,
                kind: "processing-partial-result",
                payload: {
                  target_id: targetId,
                  operation: operation.operation,
                  result,
                },
                created_at: new Date().toISOString(),
              });
              throw new QueueTargetFailureError({
                code: "metadata-sources-failed",
                reason:
                  "The selected metadata sources did not complete the task.",
                action: "Review source details before retrying.",
                retryable: true,
              });
            }
            return result;
          }
          case "backfill-tags": {
            if (!this.runtime.tags)
              throw new ProcessingTaskError("tags-unavailable");
            await this.assertQuota("agents", signal, "tag_backfill");
            return this.runtime.tags.backfill(
              operation.request.tag_ids,
              false,
              signal,
            );
          }
          case "build-archive": {
            if (!this.runtime.archive)
              throw new ProcessingTaskError("archive-unavailable");
            return this.runtime.archive.build(operation.request, signal, jobId);
          }
          case "run-processor": {
            if (!this.runtime.processors)
              throw new ProcessingTaskError("processor-unavailable");
            await this.assertQuota("agents", signal, "analyze");
            return this.runtime.processors.execute(operation.request, signal);
          }
          case "parse-documents": {
            const r = await this.runtime.documents.parseDocuments(
              operation.request,
              signal,
            );
            return { ...r };
          }
          case "recognize-literature": {
            if (!this.runtime.recognition)
              throw new ProcessingTaskError("recognition-unavailable");
            return {
              ...(await this.runtime.recognition.recognize(
                operation.request.literature_id,
                signal,
              )),
            };
          }
          case "read-bibliography-from-text": {
            if (!this.runtime.originalTextBibliography)
              throw new ProcessingTaskError(
                "original-text-bibliography-unavailable",
              );
            await this.assertQuota("agents", signal, "analyze");
            return {
              ...(await this.runtime.originalTextBibliography.readOne(
                operation.request.literature_id,
                signal,
              )),
            };
          }
          case "assess-article-identity": {
            if (!this.runtime.identity)
              throw new ProcessingTaskError("article-identity-unavailable");
            const r = await this.runtime.identity.assess(
              operation.request,
              signal,
            );
            return {
              assessment_id: r.assessment.assessment_id,
              status: r.assessment.status,
              published: r.published,
            };
          }
          case "duplicate-scan": {
            if (!this.runtime.duplicates)
              throw new ProcessingTaskError("duplicate-scan-unavailable");
            return {
              ...(await this.runtime.duplicates.runScan(jobId, signal)),
            };
          }
        }
      },
    );
  }
}
