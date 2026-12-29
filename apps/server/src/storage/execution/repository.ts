import { activityContext, withActivity } from "../../logging/activity.js";
import { randomUUID } from "node:crypto";
import {
  canonicalJsonBytes,
  sha256,
  type AbstractFillProgress,
} from "@sciretriever/contracts";
import type { JobSourceStatisticsSummary } from "./job-source-statistics.js";
import type {
  TaskPageAnswer,
  TaskPageRead,
} from "../sqlite/task-page-engine.js";
import type { JobSourceStatisticsRowInput } from "../sqlite/review-engine.js";
import {
  SqliteWorker,
  type ExecutionAttempt,
  type ExecutionEvent,
  type ExecutionJob,
  type ExecutionJobListItem,
  type ExecutionJobCursor,
  type ExecutionJobStatus,
  type ExecutionLease,
  type ExecutionBudget,
  type ExecutionBudgetClaim,
  type ExecutionBudgetUsage,
  type ExecutionIntervention,
  type ExecutionPolicySnapshot,
  type ExecutionRuntimeInspection,
  type ExecutionRecoveryResult,
  type ExecutionTarget,
  type ExecutionTargetStage,
  type ExecutionTargetStageCounts,
} from "../sqlite/worker.js";

export interface CreateExecutionJobInput {
  readonly job_id?: string;
  readonly target_kind: ExecutionJob["target_kind"];
  readonly selector: unknown;
  readonly policy_version: string;
  readonly policy: Partial<ExecutionPolicySnapshot>;
  readonly idempotency_key: string;
  readonly created_at?: string;
  /** Targets are inserted in the same worker transaction as the job when supplied. */
  readonly targets?: readonly ExecutionTarget[];
}

const DEFAULT_POLICY: ExecutionPolicySnapshot = Object.freeze({
  max_retries: 0,
  max_attempts: 1000,
  max_network_bytes: 1024 * 1024 * 1024,
  max_model_calls: 1000,
});

export function normalizeExecutionPolicy(
  value: Partial<ExecutionPolicySnapshot>,
): ExecutionPolicySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("execution policy is invalid");
  const allowed = new Set(Object.keys(DEFAULT_POLICY));
  if (Object.keys(value).some((key) => !allowed.has(key)))
    throw new TypeError("execution policy is invalid");
  const policy = { ...DEFAULT_POLICY, ...value };
  const validInteger = (item: number, minimum: number, maximum: number) =>
    Number.isSafeInteger(item) && item >= minimum && item <= maximum;
  if (
    !validInteger(policy.max_retries, 0, 100) ||
    !validInteger(policy.max_attempts, 1, 100000) ||
    !validInteger(policy.max_network_bytes, 1, 1_099_511_627_776) ||
    !validInteger(policy.max_model_calls, 0, 100000)
  )
    throw new TypeError("execution policy is invalid");
  return Object.freeze(policy);
}

/** Lifecycle is supplied by the application; storage does not choose a restart policy. */
export interface ExecutionRuntimeAdmission {
  newWork<T>(operation: () => Promise<T>): Promise<T>;
  continuation<T>(operation: () => Promise<T>): Promise<T>;
}
export const SELECTION_SELECTOR_MAX_BYTES = 4_194_304;

function executionSelectorByteLimit(selector: unknown): number {
  if (
    selector &&
    typeof selector === "object" &&
    "schema_version" in selector
  ) {
    if (selector.schema_version === 4) return SELECTION_SELECTOR_MAX_BYTES;
    if (selector.schema_version === 2 || selector.schema_version === 3)
      return "scope" in selector
        ? 32 * 1024 * 1024
        : SELECTION_SELECTOR_MAX_BYTES;
  }
  return 65_536;
}

/** Typed repository for the v2 durable execution surface. */
export class ExecutionRepository {
  private readonly activeFreezing = new Set<string>();

  constructor(
    private readonly database: SqliteWorker,
    private readonly restart?: ExecutionRuntimeAdmission,
  ) {}

  /** Track a selection job currently freezing in this process so recovery cannot reap it. */
  trackFreezing(jobId: string): () => void {
    this.activeFreezing.add(jobId);
    return () => {
      this.activeFreezing.delete(jobId);
    };
  }

  get canWriteReview(): boolean {
    return this.database.canWriteReview;
  }

  withRuntime<T>(operation: () => Promise<T>): Promise<T> {
    return this.restart
      ? this.restart.continuation(() =>
          this.database.withExecutionRuntime(operation),
        )
      : this.database.withExecutionRuntime(operation);
  }

  inspect(): Promise<ExecutionRuntimeInspection> {
    return this.database.inspectExecutionRuntime();
  }

  async createJob(input: CreateExecutionJobInput): Promise<ExecutionJob> {
    const createdAt = input.created_at ?? new Date().toISOString();
    const policy = normalizeExecutionPolicy(input.policy);
    const selectorBytes = canonicalJsonBytes(input.selector);
    if (selectorBytes.byteLength > executionSelectorByteLimit(input.selector))
      throw new TypeError("execution selector is invalid");
    const job: ExecutionJob = {
      job_id: input.job_id ?? `job-${randomUUID()}`,
      target_kind: input.target_kind,
      selector: input.selector,
      policy_version: input.policy_version,
      status: "queued",
      idempotency_key: input.idempotency_key,
      created_at: createdAt,
      finished_at: null,
    };
    const context = activityContext();
    const policyHash = await sha256(canonicalJsonBytes(policy));
    const create = () =>
      this.database.createExecutionJob(
        job,
        policyHash,
        policy,
        input.targets ?? [],
        { actor: context.actor, operation: context.operation ?? "task-create" },
      );
    return this.restart ? this.restart.newWork(create) : create();
  }
  async withOrigin<T>(jobId: string, action: () => Promise<T>): Promise<T> {
    const origin = await this.database.review<{
      actor: string;
      operation: string;
    } | null>("job-origin-get", { job_id: jobId });
    return withActivity(
      {
        actor: origin?.actor ?? "historical:unknown",
        job_id: jobId,
        operation: origin?.operation ?? "task-run",
      },
      action,
    );
  }

  getJob(jobId: string): Promise<ExecutionJob | null> {
    return this.database.getExecutionJob(jobId);
  }
  getJobStatus(jobId: string): Promise<ExecutionJobStatus | null> {
    return this.database.getExecutionJobStatus(jobId);
  }
  getJobProgress(jobId: string) {
    return this.database.getExecutionJobProgress(jobId);
  }
  requestStart(jobId: string): Promise<ExecutionJob | null> {
    return this.database.requestExecutionStart(
      jobId,
      `event-${randomUUID()}`,
      activityContext().actor,
      new Date().toISOString(),
    );
  }
  listRequestedJobs(): Promise<readonly string[]> {
    return this.database.listRequestedExecutionJobs();
  }
  getPolicy(jobId: string): Promise<ExecutionPolicySnapshot | null> {
    return this.database.getExecutionPolicy(jobId);
  }
  getBudget(jobId: string): Promise<ExecutionBudget | null> {
    return this.database.getExecutionBudget(jobId);
  }
  consumeBudget(
    jobId: string,
    usage: ExecutionBudgetUsage,
    now?: string,
  ): Promise<ExecutionBudgetClaim> {
    return this.database.consumeExecutionBudget(jobId, usage, now);
  }

  listJobs(
    limit = 100,
    order: "oldest" | "newest" | "finished" = "oldest",
    before: ExecutionJobCursor | null = null,
    statuses: readonly ExecutionJobStatus[] = [],
  ): Promise<readonly ExecutionJobListItem[]> {
    return this.database.listExecutionJobs(limit, order, before, statuses);
  }
  listTargets(
    jobId: string,
    limit = 1000,
    visibleOnly = false,
  ): Promise<readonly ExecutionTarget[]> {
    return this.database.listExecutionTargets(jobId, limit, visibleOnly);
  }
  listTargetsPage(
    jobId: string,
    options?: {
      readonly afterOrdinal?: number;
      readonly limit?: number;
      readonly stage?: ExecutionTargetStage;
      readonly eligibleAt?: string;
      readonly visibleOnly?: boolean;
    },
  ): Promise<readonly ExecutionTarget[]> {
    return this.database.listExecutionTargetsPage(jobId, options);
  }
  targetStageCounts(jobId: string): Promise<ExecutionTargetStageCounts> {
    return this.database.getExecutionTargetStageCounts(jobId);
  }
  listAttempts(
    targetId: string,
    limit = 1000,
  ): Promise<readonly ExecutionAttempt[]> {
    return this.database.listExecutionAttempts(targetId, limit);
  }
  recover(bootId: string, now?: string): Promise<ExecutionRecoveryResult> {
    return this.database.recoverExecution(bootId, now, [
      ...this.activeFreezing,
    ]);
  }

  updateJob(
    jobId: string,
    status: ExecutionJobStatus,
    finishedAt: string | null = null,
  ): Promise<ExecutionJob> {
    return this.database.updateExecutionJob(jobId, status, finishedAt);
  }

  /** Operator control uses a short SQLite transaction outside long Entry admission. */
  controlJob(
    jobId: string,
    status: "paused" | "cancelled",
    finishedAt: string | null = null,
  ): Promise<ExecutionJob> {
    return this.database.controlExecutionJob(jobId, status, finishedAt);
  }

  /** Preserve an external pause/cancel that wins the race with finalization. */
  updateJobIfActive(
    jobId: string,
    status: ExecutionJobStatus,
    finishedAt: string | null = null,
  ): Promise<ExecutionJob> {
    return this.database.updateExecutionJob(jobId, status, finishedAt, true);
  }

  putTarget(target: ExecutionTarget): Promise<ExecutionTarget> {
    return this.database.putExecutionTarget(target);
  }

  /** Insert one bounded page of frozen targets in its own short write transaction. */
  putTargetsPage(
    jobId: string,
    targets: readonly ExecutionTarget[],
  ): Promise<{ readonly written: number }> {
    return this.database.executionTargetsBatch<{ readonly written: number }>({
      op: "put-page",
      job_id: jobId,
      targets,
    });
  }

  /** Finalize a paged frozen job header and budget once all target pages are written. */
  async finalizeFrozenJob(
    jobId: string,
    selector: unknown,
    policyVersion: string,
    policyInput: Partial<ExecutionPolicySnapshot>,
    updatedAt = new Date().toISOString(),
  ): Promise<ExecutionJob> {
    const policy = normalizeExecutionPolicy(policyInput);
    const policySha256 = await sha256(canonicalJsonBytes(policy));
    const selectorBytes = canonicalJsonBytes(selector);
    if (selectorBytes.byteLength > executionSelectorByteLimit(selector))
      throw new TypeError("execution selector is invalid");
    return this.database.executionTargetsBatch<ExecutionJob>({
      op: "finalize-frozen",
      job_id: jobId,
      selector,
      policy_version: policyVersion,
      policy_sha256: policySha256,
      policy,
      updated_at: updatedAt,
    });
  }

  /** Remove an incomplete freezing job and cascade its partially written targets. */
  abortFreezingJob(
    jobId: string,
    olderThan?: string,
  ): Promise<{ readonly deleted: boolean }> {
    return this.database.executionTargetsBatch<{ readonly deleted: boolean }>({
      op: "abort-freezing",
      job_id: jobId,
      ...(olderThan !== undefined ? { older_than: olderThan } : {}),
    });
  }

  getTarget(targetId: string): Promise<ExecutionTarget | null> {
    return this.database.getExecutionTarget(targetId);
  }

  claimTarget(
    jobId: string,
    now = new Date().toISOString(),
    targetId: string | null = null,
    afterOrdinal = -1,
  ): Promise<ExecutionTarget | null> {
    return this.database.claimExecutionTarget(
      jobId,
      now,
      targetId,
      afterOrdinal,
    );
  }

  updateTarget(
    targetId: string,
    stage: ExecutionTargetStage,
    disposition: ExecutionTarget["disposition"],
    nextEligibleAt: string | null = null,
  ): Promise<ExecutionTarget> {
    return this.database.updateExecutionTarget(
      targetId,
      stage,
      disposition,
      nextEligibleAt,
    );
  }

  startAttempt(attempt: ExecutionAttempt): Promise<ExecutionAttempt> {
    return this.database.startExecutionAttempt(attempt);
  }

  finishAttempt(
    attemptId: string,
    status: ExecutionAttempt["status"],
    finishedAt = new Date().toISOString(),
    failure: ExecutionAttempt["failure"] = null,
    usage: unknown = null,
  ): Promise<ExecutionAttempt> {
    return this.database.finishExecutionAttempt(
      attemptId,
      status,
      finishedAt,
      failure,
      usage,
    );
  }

  appendEvent(event: ExecutionEvent): Promise<ExecutionEvent> {
    return this.database.appendExecutionEvent(event);
  }
  appendMetadataEvent(event: ExecutionEvent): Promise<void> {
    return this.database.appendMetadataEvent(event);
  }
  citationCheckpoints(
    jobId: string,
    targetId: string,
    range?: { readonly after: number; readonly through: number },
  ) {
    return this.database.citationCheckpoints(jobId, targetId, range);
  }
  abstractFillProgress(jobId: string): Promise<AbstractFillProgress | null> {
    return this.database.run({
      kind: "abstract_fill",
      request: { op: "progress", job_id: jobId },
    });
  }
  taskPage<R extends TaskPageRead>(request: R): Promise<TaskPageAnswer<R>> {
    return this.database.run({ kind: "task_page", request });
  }
  sourceRecordPage(request: {
    job_id: string | null;
    from: string | null;
    through: string;
    after: number;
    snapshot: number | null;
    limit: number;
  }) {
    return this.database.review<{
      snapshot: number;
      recorded_since: string | null;
      events: readonly ExecutionEvent[];
      next_after: number | null;
    }>("source-records-page", request);
  }

  sourceStatisticsSnapshot(request: { from: string | null; through: string }) {
    return this.database.review<{
      snapshot: number;
      has_table: boolean;
      recorded_since_cached: { job_id: string; job_created_at: string } | null;
      in_range_cached: readonly {
        job_id: string;
        summary: JobSourceStatisticsSummary;
      }[];
      in_range_stale: readonly { job_id: string; past_through: boolean }[];
      recorded_since_stale: readonly {
        job_id: string;
        past_through: boolean;
      }[];
      to_finalize: readonly JobSourceStatisticsRowInput[];
    }>("source-statistics-snapshot", request);
  }

  computeJobSourceStatistics(request: {
    snapshot: number;
    through: string;
    job_ids: readonly string[];
  }) {
    return this.database.review<{
      entries: readonly {
        job_id: string;
        job_created_at: string;
        has_source_events: boolean;
        summary: JobSourceStatisticsSummary;
        persist: JobSourceStatisticsRowInput | null;
      }[];
      processed_count: number;
    }>("job-source-statistics-compute", request);
  }

  putJobSourceStatistics(entries: readonly JobSourceStatisticsRowInput[]) {
    return this.database.review<{ written: number }>(
      "job-source-statistics-put",
      { entries },
    );
  }

  getEvent(jobId: string, eventId: string): Promise<ExecutionEvent | null> {
    return this.database.getExecutionEvent(jobId, eventId);
  }
  getLatestTargetAttemptEvent(
    jobId: string,
    targetId: string,
  ): Promise<ExecutionEvent | null> {
    return this.database.getLatestExecutionTargetAttemptEvent(jobId, targetId);
  }
  latestPauseEvent(jobId: string): Promise<ExecutionEvent | null> {
    return this.database.getLatestExecutionPauseEvent(jobId);
  }
  listEvents(
    jobId: string,
    after = -1,
    limit = 100,
    order: "oldest" | "newest" = "oldest",
  ): Promise<readonly ExecutionEvent[]> {
    return this.database.listExecutionEvents(jobId, after, limit, order);
  }

  /** Separate from the technical event tail; bounded, oldest-first pagination. */
  async acquisitionEvents(
    jobId: string,
  ): Promise<{ events: readonly ExecutionEvent[]; truncated: boolean }> {
    const events: ExecutionEvent[] = [];
    let after = -1;
    while (events.length < 10000) {
      const page = await this.database.listExecutionEvents(
        jobId,
        after,
        1000,
        "oldest",
        true,
      );
      events.push(...page);
      if (page.length < 1000) return { events, truncated: false };
      after = page.at(-1)!.sequence;
    }
    return {
      events,
      truncated:
        (
          await this.database.listExecutionEvents(
            jobId,
            after,
            1,
            "oldest",
            true,
          )
        ).length > 0,
    };
  }

  taskDetailEvents(jobId: string, withActivity: boolean) {
    return this.database.taskDetailEvents(
      jobId,
      new Date().toISOString(),
      withActivity,
    );
  }

  putIntervention(
    intervention: ExecutionIntervention,
  ): Promise<ExecutionIntervention> {
    return this.database.putExecutionIntervention(intervention);
  }
  putInterventionIfActive(
    intervention: ExecutionIntervention,
  ): Promise<ExecutionIntervention | null> {
    return this.database.putExecutionInterventionIfActive(intervention);
  }

  listInterventions(
    jobId: string,
    limit = 100,
  ): Promise<readonly ExecutionIntervention[]> {
    return this.database.listExecutionInterventions(jobId, limit);
  }

  resolveIntervention(
    interventionId: string,
    status: "resolved" | "expired",
    resolution: unknown,
    resolvedAt?: string,
  ): Promise<ExecutionIntervention> {
    return this.database.resolveExecutionIntervention(
      interventionId,
      status,
      resolution,
      resolvedAt,
    );
  }

  acquireLease(lease: ExecutionLease): Promise<ExecutionLease> {
    return this.database.acquireExecutionLease(lease);
  }

  releaseLease(
    leaseId: string,
    releasedAt = new Date().toISOString(),
  ): Promise<boolean> {
    return this.database.releaseExecutionLease(leaseId, releasedAt);
  }
}
