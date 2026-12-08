import type { CatalogWriteAdmission } from "../../storage/write-admission.js";
import {
  parseAcquirePdfSelector,
  type IntakeTaskScope,
  parseIntakeTaskScope,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type {
  ExecutionAttempt,
  ExecutionAttemptStage,
  ExecutionPolicySnapshot,
  ExecutionTarget,
} from "../../storage/sqlite/worker.js";
import {
  ExecutionRepository,
  normalizeExecutionPolicy,
  type CreateExecutionJobInput,
} from "../../storage/execution/repository.js";
import { canonicalJsonBytes, sha256 } from "@sciretriever/contracts";
import {
  parseLiteratureId,
  parseMetaLiteratureId,
  type BatchGoal,
  type CompletionTarget,
  type StableFailure,
} from "@sciretriever/contracts";
import type { LiteratureSelector } from "../../entry/selectors.js";
import type { LiteratureQueryService } from "../../literature/query.js";
import {
  DatabaseCompletionService,
  type DatabaseCompletionTargetOutcome,
  type FrozenCompletionTarget,
} from "../../entry/database-completion.js";
import type { DraftBackfillService } from "./drafts.js";

export interface ExecutionRunResult {
  readonly target_id: string;
  readonly outcome: "completed" | "skipped" | "failed" | "interrupted";
  readonly failure: ExecutionAttempt["failure"];
}

export type ExecutionTargetHandler = (
  target: ExecutionTarget,
  signal: AbortSignal,
) => Promise<"completed" | "skipped">;

export interface ExecutionRunOptions {
  readonly boot_id?: string;
  readonly workspace_id?: string | null;
  readonly now?: string;
  readonly signal?: AbortSignal;
  readonly max_retries?: number;
  readonly retry_delay_ms?: number;
  readonly stage_for_target?: (
    target: ExecutionTarget,
  ) => ExecutionAttemptStage;
}

export interface ExecutionBatchRunOptions extends ExecutionRunOptions {
  readonly concurrency?: number;
  readonly max_targets?: number;
}

export interface ExecutionTwoLaneRunOptions extends ExecutionRunOptions {
  readonly lane1_concurrency?: number;
  readonly lane2_concurrency?: number;
  readonly max_targets?: number;
}

export interface TwoLaneTargetHandler<TState> {
  classify(
    target: ExecutionTarget,
    signal: AbortSignal,
  ): Promise<
    | { readonly route: "lane1" }
    | { readonly route: "lane2"; readonly state: TState }
    | {
        readonly route: "settled";
        readonly disposition: "completed" | "skipped";
      }
  >;
  runLane1(
    target: ExecutionTarget,
    signal: AbortSignal,
  ): Promise<
    | { readonly next: "lane2"; readonly state: TState }
    | {
        readonly next: "done";
        readonly disposition: "completed" | "skipped";
      }
  >;
  runLane2(
    target: ExecutionTarget,
    state: TState,
    signal: AbortSignal,
  ): Promise<"completed" | "skipped">;
}

/** A stable handler signal for failures that may consume another bounded attempt. */
export class QueueRetryableError extends Error {
  constructor(message = "execution target is retryable") {
    super(message);
    this.name = "QueueRetryableError";
  }
}

export class QueuePausedError extends Error {
  constructor(
    readonly failure: ExecutionAttempt["failure"],
    readonly pauseDetail?: Readonly<Record<string, unknown>>,
  ) {
    super("execution paused for assistance");
    this.name = "QueuePausedError";
  }
}

/** Stable Entry failure propagated into the durable attempt without reclassification. */
export class QueueTargetFailureError extends Error {
  constructor(readonly failure: NonNullable<ExecutionAttempt["failure"]>) {
    super("execution target failed");
    this.name = "QueueTargetFailureError";
  }
}

/**
 * Minimal durable queue. It claims one target at a time for a job, persists
 * each attempt and event, and always releases its lease in a finally block.
 * Browser workspaces can therefore remain single writer while independent
 * jobs are scheduled by a caller.
 */
export class ExecutionQueue {
  constructor(private readonly repository: ExecutionRepository) {}

  createJob(input: CreateExecutionJobInput) {
    return this.repository.createJob(input);
  }

  pause(jobId: string) {
    return this.repository.controlJob(jobId, "paused");
  }

  resume(jobId: string) {
    return this.repository.updateJob(jobId, "queued");
  }

  cancel(jobId: string, finishedAt = new Date().toISOString()) {
    return this.repository.controlJob(jobId, "cancelled", finishedAt);
  }

  runNext(
    jobId: string,
    handler: ExecutionTargetHandler,
    options: ExecutionRunOptions = {},
  ): Promise<ExecutionRunResult | null> {
    return this.repository.withRuntime(() =>
      this.runNextOwned(jobId, handler, options),
    );
  }

  private async runNextOwned(
    jobId: string,
    handler: ExecutionTargetHandler,
    options: ExecutionRunOptions,
    leaseHeld = false,
    batch?: {
      readonly policy: ExecutionPolicySnapshot;
      afterOrdinal: number;
    },
  ): Promise<ExecutionRunResult | null> {
    const bootId = options.boot_id ?? randomUUID();
    const policy = batch?.policy ?? (await this.repository.getPolicy(jobId));
    if (!policy) throw new TypeError("execution policy is unavailable");
    const maxRetries = Math.min(
      options.max_retries ?? policy.max_retries,
      policy.max_retries,
    );
    const retryDelay = options.retry_delay_ms ?? 0;
    if (
      !Number.isSafeInteger(maxRetries) ||
      maxRetries < 0 ||
      maxRetries > 100 ||
      !Number.isSafeInteger(retryDelay) ||
      retryDelay < 0 ||
      retryDelay > 86_400_000
    )
      throw new TypeError("execution retry bounds are invalid");
    const leaseId = `lease-${randomUUID()}`;
    const acquiredAt = new Date().toISOString();
    if (!leaseHeld)
      await this.repository.acquireLease({
        lease_id: leaseId,
        job_id: jobId,
        workspace_id: options.workspace_id ?? null,
        boot_id: bootId,
        control_epoch: 0,
        acquired_at: acquiredAt,
        released_at: null,
      });
    try {
      const target = await this.repository.claimTarget(
        jobId,
        options.now ?? new Date().toISOString(),
        null,
        batch ? batch.afterOrdinal : -1,
      );
      if (!target) {
        if (!batch) await this.finalizeJob(jobId);
        return null;
      }
      if (batch && target.ordinal > batch.afterOrdinal)
        batch.afterOrdinal = target.ordinal;
      const attemptBudget = await this.repository.consumeBudget(
        jobId,
        { attempts: 1, network_bytes: 0, model_calls: 0 },
        options.now ?? new Date().toISOString(),
      );
      if (!attemptBudget.accepted) {
        const failure = {
          code: "execution-budget-exhausted",
          reason: "The frozen job attempt budget is exhausted.",
          action: "Create a new job with an explicitly reviewed policy.",
          retryable: false,
        };
        await this.repository.updateTarget(
          target.target_id,
          "skipped",
          "skipped",
        );
        await this.repository.appendEvent({
          event_id: `event-${randomUUID()}`,
          job_id: jobId,
          sequence: -1,
          kind: "target-budget-exhausted",
          payload: { target_id: target.target_id, failure },
          created_at: new Date().toISOString(),
        });
        if (!batch) await this.finalizeJob(jobId);
        return { target_id: target.target_id, outcome: "skipped", failure };
      }
      const previousAttempts = (
        await this.repository.listAttempts(target.target_id)
      ).length;
      const attemptId = `attempt-${randomUUID()}`;
      const controller = new AbortController();
      const abort = () => controller.abort();
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      try {
        const attemptStage: ExecutionAttemptStage =
          options.stage_for_target?.(target) ??
          (["acquisition", "parsing", "analysis", "literature"].includes(
            target.stage,
          )
            ? (target.stage as ExecutionAttemptStage)
            : "acquisition");
        try {
          if (options.stage_for_target)
            await this.repository.updateTarget(
              target.target_id,
              attemptStage,
              "pending",
            );
          await this.repository.startAttempt({
            attempt_id: attemptId,
            target_id: target.target_id,
            stage: attemptStage,
            status: "running",
            started_at: acquiredAt,
            finished_at: null,
            failure: null,
            usage: null,
          });
        } catch (error) {
          const retry = previousAttempts < maxRetries;
          if (retry && batch) batch.afterOrdinal = -1;
          await this.repository.updateTarget(
            target.target_id,
            retry ? "queued" : "interrupted",
            retry ? "pending" : "interrupted",
            retry ? new Date(Date.now() + retryDelay).toISOString() : null,
          );
          throw error;
        }
        await this.repository.appendEvent({
          event_id: `event-${randomUUID()}`,
          job_id: jobId,
          sequence: -1,
          kind: "attempt-started",
          payload: { target_id: target.target_id, attempt_id: attemptId },
          created_at: acquiredAt,
        });
        let outcome: ExecutionRunResult["outcome"] = "completed";
        let failure: ExecutionRunResult["failure"] = null;
        try {
          if (controller.signal.aborted) throw new QueueInterruptedError();
          const result = await handler(target, controller.signal);
          outcome = result;
          await this.repository.updateTarget(
            target.target_id,
            result === "skipped" ? "skipped" : "completed",
            result === "skipped" ? "skipped" : "completed",
          );
          await this.repository.finishAttempt(
            attemptId,
            "completed",
            new Date().toISOString(),
            null,
            null,
          );
        } catch (error) {
          if (error instanceof QueuePausedError) {
            if (batch) batch.afterOrdinal = -1;
            outcome = "interrupted";
            failure = error.failure;
            await this.repository.updateTarget(
              target.target_id,
              "queued",
              "pending",
            );
            await this.repository.finishAttempt(
              attemptId,
              "interrupted",
              new Date().toISOString(),
              failure,
              null,
            );
            await this.repository.appendEvent({
              event_id: `event-${randomUUID()}`,
              job_id: jobId,
              sequence: -1,
              kind: "attempt-paused-for-assistance",
              payload: {
                target_id: target.target_id,
                attempt_id: attemptId,
                failure,
                ...(error.pauseDetail ?? {}),
              },
              created_at: new Date().toISOString(),
            });
            await this.repository.updateJob(jobId, "paused");
            return { target_id: target.target_id, outcome, failure };
          }
          outcome =
            error instanceof QueueInterruptedError ? "interrupted" : "failed";
          const retryable =
            outcome === "interrupted" ||
            error instanceof QueueRetryableError ||
            (error instanceof QueueTargetFailureError &&
              error.failure.retryable);
          const retry = retryable && previousAttempts < maxRetries;
          failure =
            error instanceof QueueTargetFailureError
              ? error.failure
              : {
                  code:
                    outcome === "interrupted"
                      ? "execution-interrupted"
                      : "execution-handler-failed",
                  reason: "The execution target did not complete.",
                  action:
                    "Retry the target after inspecting its persisted attempt.",
                  retryable,
                };
          if (retry && batch) batch.afterOrdinal = -1;
          await this.repository.updateTarget(
            target.target_id,
            retry ? "queued" : outcome,
            retry ? "pending" : outcome,
            retry ? new Date(Date.now() + retryDelay).toISOString() : null,
          );
          await this.repository.finishAttempt(
            attemptId,
            outcome,
            new Date().toISOString(),
            failure,
            null,
          );
        }
        await this.repository.appendEvent({
          event_id: `event-${randomUUID()}`,
          job_id: jobId,
          sequence: -1,
          kind:
            failure?.retryable &&
            (await this.repository.getTarget(target.target_id))?.stage ===
              "queued"
              ? "attempt-retry-scheduled"
              : `attempt-${outcome}`,
          payload: {
            target_id: target.target_id,
            attempt_id: attemptId,
            failure,
          },
          created_at: new Date().toISOString(),
        });
        if (!batch) await this.finalizeJob(jobId);
        return { target_id: target.target_id, outcome, failure };
      } finally {
        options.signal?.removeEventListener("abort", abort);
      }
    } finally {
      if (!leaseHeld) await this.repository.releaseLease(leaseId);
    }
  }

  async recover(bootId = randomUUID(), now = new Date().toISOString()) {
    return this.repository.recover(bootId, now);
  }

  private async finalizeJob(jobId: string): Promise<void> {
    const status = await this.repository.getJobStatus(jobId);
    if (!status || ["paused", "cancelled"].includes(status)) return;
    const counts = await this.repository.targetStageCounts(jobId);
    if (
      counts.queued > 0 ||
      counts.acquisition > 0 ||
      counts.parsing > 0 ||
      counts.analysis > 0 ||
      counts.literature > 0
    )
      return;
    const next =
      counts.failed > 0
        ? "failed"
        : counts.interrupted > 0
          ? "interrupted"
          : "completed";
    await this.repository.updateJobIfActive(
      jobId,
      next,
      new Date().toISOString(),
    );
  }

  runUntilIdle(
    jobId: string,
    handler: ExecutionTargetHandler,
    options: ExecutionBatchRunOptions = {},
  ): Promise<readonly ExecutionRunResult[]> {
    return this.repository.withRuntime(() =>
      this.runUntilIdleOwned(jobId, handler, options),
    );
  }

  private async runUntilIdleOwned(
    jobId: string,
    handler: ExecutionTargetHandler,
    options: ExecutionBatchRunOptions,
  ): Promise<readonly ExecutionRunResult[]> {
    const results: ExecutionRunResult[] = [];
    const max = options.max_targets ?? 1000;
    if (!Number.isSafeInteger(max) || max < 1 || max > 10000)
      throw new TypeError("execution queue bound is invalid");
    const concurrency = options.concurrency ?? 1;
    if (
      !Number.isSafeInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > 100
    )
      throw new TypeError("execution concurrency is invalid");
    const policy = await this.repository.getPolicy(jobId);
    if (!policy) throw new TypeError("execution policy is unavailable");
    const leaseId = `lease-${randomUUID()}`,
      bootId = options.boot_id ?? randomUUID();
    await this.repository.acquireLease({
      lease_id: leaseId,
      job_id: jobId,
      workspace_id: options.workspace_id ?? null,
      boot_id: bootId,
      control_epoch: 0,
      acquired_at: new Date().toISOString(),
      released_at: null,
    });
    const batch = { policy, afterOrdinal: -1 };
    let admitted = 0;
    try {
      const settled = await Promise.allSettled(
        Array.from({ length: concurrency }, async () => {
          while (admitted < max) {
            if (options.signal?.aborted) break;
            admitted++;
            const next = await this.runNextOwned(
              jobId,
              handler,
              { ...options, boot_id: bootId },
              true,
              batch,
            );
            if (!next) break;
            results.push(next);
          }
        }),
      );
      const failed = settled.find((r) => r.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      await this.finalizeJob(jobId);
    } finally {
      await this.repository.releaseLease(leaseId);
    }
    return Object.freeze(results);
  }

  private async claimAndStartTarget(
    jobId: string,
    options: ExecutionRunOptions,
    maxRetries: number,
    retryDelay: number,
    batch: {
      readonly policy: ExecutionPolicySnapshot;
      afterOrdinal: number;
    },
  ): Promise<
    | { readonly kind: "empty" }
    | { readonly kind: "result"; readonly result: ExecutionRunResult }
    | {
        readonly kind: "claimed";
        readonly target: ExecutionTarget;
        readonly attemptId: string;
        readonly previousAttempts: number;
      }
  > {
    const acquiredAt = new Date().toISOString();
    const target = await this.repository.claimTarget(
      jobId,
      options.now ?? acquiredAt,
      null,
      batch.afterOrdinal,
    );
    if (!target) return { kind: "empty" };
    if (target.ordinal > batch.afterOrdinal)
      batch.afterOrdinal = target.ordinal;
    const attemptBudget = await this.repository.consumeBudget(
      jobId,
      { attempts: 1, network_bytes: 0, model_calls: 0 },
      options.now ?? acquiredAt,
    );
    if (!attemptBudget.accepted) {
      const failure = {
        code: "execution-budget-exhausted",
        reason: "The frozen job attempt budget is exhausted.",
        action: "Create a new job with an explicitly reviewed policy.",
        retryable: false,
      };
      await this.repository.updateTarget(
        target.target_id,
        "skipped",
        "skipped",
      );
      await this.repository.appendEvent({
        event_id: `event-${randomUUID()}`,
        job_id: jobId,
        sequence: -1,
        kind: "target-budget-exhausted",
        payload: { target_id: target.target_id, failure },
        created_at: new Date().toISOString(),
      });
      return {
        kind: "result",
        result: { target_id: target.target_id, outcome: "skipped", failure },
      };
    }
    const previousAttempts = (
      await this.repository.listAttempts(target.target_id)
    ).length;
    const attemptId = `attempt-${randomUUID()}`;
    const attemptStage: ExecutionAttemptStage =
      options.stage_for_target?.(target) ??
      (["acquisition", "parsing", "analysis", "literature"].includes(
        target.stage,
      )
        ? (target.stage as ExecutionAttemptStage)
        : "acquisition");
    try {
      if (options.stage_for_target)
        await this.repository.updateTarget(
          target.target_id,
          attemptStage,
          "pending",
        );
      await this.repository.startAttempt({
        attempt_id: attemptId,
        target_id: target.target_id,
        stage: attemptStage,
        status: "running",
        started_at: acquiredAt,
        finished_at: null,
        failure: null,
        usage: null,
      });
    } catch (error) {
      const retry = previousAttempts < maxRetries;
      if (retry) batch.afterOrdinal = -1;
      await this.repository.updateTarget(
        target.target_id,
        retry ? "queued" : "interrupted",
        retry ? "pending" : "interrupted",
        retry ? new Date(Date.now() + retryDelay).toISOString() : null,
      );
      throw error;
    }
    await this.repository.appendEvent({
      event_id: `event-${randomUUID()}`,
      job_id: jobId,
      sequence: -1,
      kind: "attempt-started",
      payload: { target_id: target.target_id, attempt_id: attemptId },
      created_at: acquiredAt,
    });
    return { kind: "claimed", target, attemptId, previousAttempts };
  }

  private async settleClaimedSuccess(
    jobId: string,
    claimed: {
      readonly target: ExecutionTarget;
      readonly attemptId: string;
    },
    outcome: "completed" | "skipped",
  ): Promise<ExecutionRunResult> {
    await this.repository.updateTarget(
      claimed.target.target_id,
      outcome,
      outcome,
    );
    await this.repository.finishAttempt(
      claimed.attemptId,
      "completed",
      new Date().toISOString(),
      null,
      null,
    );
    await this.repository.appendEvent({
      event_id: `event-${randomUUID()}`,
      job_id: jobId,
      sequence: -1,
      kind: `attempt-${outcome}`,
      payload: {
        target_id: claimed.target.target_id,
        attempt_id: claimed.attemptId,
        failure: null,
      },
      created_at: new Date().toISOString(),
    });
    return { target_id: claimed.target.target_id, outcome, failure: null };
  }

  private async settleClaimedFailure(
    jobId: string,
    claimed: {
      readonly target: ExecutionTarget;
      readonly attemptId: string;
      readonly previousAttempts: number;
    },
    error: unknown,
    maxRetries: number,
    retryDelay: number,
    batch: { afterOrdinal: number },
  ): Promise<ExecutionRunResult> {
    if (error instanceof QueuePausedError) {
      batch.afterOrdinal = -1;
      const failure = error.failure;
      await this.repository.updateTarget(
        claimed.target.target_id,
        "queued",
        "pending",
      );
      await this.repository.finishAttempt(
        claimed.attemptId,
        "interrupted",
        new Date().toISOString(),
        failure,
        null,
      );
      await this.repository.appendEvent({
        event_id: `event-${randomUUID()}`,
        job_id: jobId,
        sequence: -1,
        kind: "attempt-paused-for-assistance",
        payload: {
          target_id: claimed.target.target_id,
          attempt_id: claimed.attemptId,
          failure,
          ...(error.pauseDetail ?? {}),
        },
        created_at: new Date().toISOString(),
      });
      await this.repository.updateJob(jobId, "paused");
      return {
        target_id: claimed.target.target_id,
        outcome: "interrupted",
        failure,
      };
    }
    const outcome: "interrupted" | "failed" =
      error instanceof QueueInterruptedError ? "interrupted" : "failed";
    const retryable =
      outcome === "interrupted" ||
      error instanceof QueueRetryableError ||
      (error instanceof QueueTargetFailureError && error.failure.retryable);
    const retry = retryable && claimed.previousAttempts < maxRetries;
    const failure: NonNullable<ExecutionAttempt["failure"]> =
      error instanceof QueueTargetFailureError
        ? error.failure
        : {
            code:
              outcome === "interrupted"
                ? "execution-interrupted"
                : "execution-handler-failed",
            reason: "The execution target did not complete.",
            action: "Retry the target after inspecting its persisted attempt.",
            retryable,
          };
    if (retry) batch.afterOrdinal = -1;
    await this.repository.updateTarget(
      claimed.target.target_id,
      retry ? "queued" : outcome,
      retry ? "pending" : outcome,
      retry ? new Date(Date.now() + retryDelay).toISOString() : null,
    );
    await this.repository.finishAttempt(
      claimed.attemptId,
      outcome,
      new Date().toISOString(),
      failure,
      null,
    );
    await this.repository.appendEvent({
      event_id: `event-${randomUUID()}`,
      job_id: jobId,
      sequence: -1,
      kind:
        failure.retryable &&
        (await this.repository.getTarget(claimed.target.target_id))?.stage ===
          "queued"
          ? "attempt-retry-scheduled"
          : `attempt-${outcome}`,
      payload: {
        target_id: claimed.target.target_id,
        attempt_id: claimed.attemptId,
        failure,
      },
      created_at: new Date().toISOString(),
    });
    return { target_id: claimed.target.target_id, outcome, failure };
  }

  /**
   * Two-lane pipeline execution: lane 1 claims targets up to
   * `lane1_concurrency`, releases each lane 1 slot as soon as lane 1 finishes,
   * and hands eligible targets to a FIFO lane 2 queue drained concurrently up
   * to `lane2_concurrency`. Cancellation aborts both lanes together.
   */
  runTwoLane<TState>(
    jobId: string,
    handler: TwoLaneTargetHandler<TState>,
    options: ExecutionTwoLaneRunOptions = {},
  ): Promise<readonly ExecutionRunResult[]> {
    return this.repository.withRuntime(() =>
      this.runTwoLaneOwned(jobId, handler, options),
    );
  }

  private async runTwoLaneOwned<TState>(
    jobId: string,
    handler: TwoLaneTargetHandler<TState>,
    options: ExecutionTwoLaneRunOptions,
  ): Promise<readonly ExecutionRunResult[]> {
    const results: ExecutionRunResult[] = [];
    const max = options.max_targets ?? 1000;
    if (!Number.isSafeInteger(max) || max < 1 || max > 10000)
      throw new TypeError("execution queue bound is invalid");
    const lane1Concurrency = options.lane1_concurrency ?? 4;
    const lane2Concurrency = options.lane2_concurrency ?? 4;
    if (
      !Number.isSafeInteger(lane1Concurrency) ||
      lane1Concurrency < 1 ||
      lane1Concurrency > 100 ||
      !Number.isSafeInteger(lane2Concurrency) ||
      lane2Concurrency < 1 ||
      lane2Concurrency > 100
    )
      throw new TypeError("execution concurrency is invalid");
    const policy = await this.repository.getPolicy(jobId);
    if (!policy) throw new TypeError("execution policy is unavailable");
    const maxRetries = Math.min(
      options.max_retries ?? policy.max_retries,
      policy.max_retries,
    );
    const retryDelay = options.retry_delay_ms ?? 0;
    if (
      !Number.isSafeInteger(maxRetries) ||
      maxRetries < 0 ||
      maxRetries > 100 ||
      !Number.isSafeInteger(retryDelay) ||
      retryDelay < 0 ||
      retryDelay > 86_400_000
    )
      throw new TypeError("execution retry bounds are invalid");
    const leaseId = `lease-${randomUUID()}`,
      bootId = options.boot_id ?? randomUUID();
    await this.repository.acquireLease({
      lease_id: leaseId,
      job_id: jobId,
      workspace_id: options.workspace_id ?? null,
      boot_id: bootId,
      control_epoch: 0,
      acquired_at: new Date().toISOString(),
      released_at: null,
    });
    const batch = { policy, afterOrdinal: -1 };
    let admitted = 0;
    let lane1Finished = false;
    let paused = false;
    const lane2Queue: Array<{
      readonly claimed: {
        readonly target: ExecutionTarget;
        readonly attemptId: string;
        readonly previousAttempts: number;
      };
      readonly state: TState;
    }> = [];
    const lane2Waiters: Array<() => void> = [];
    const wakeLane2 = () => {
      const waiter = lane2Waiters.shift();
      if (waiter) waiter();
    };
    const wakeAllLane2 = () => {
      while (lane2Waiters.length > 0) lane2Waiters.shift()!();
    };
    const controller = new AbortController();
    const abort = () => {
      controller.abort();
      wakeAllLane2();
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    try {
      const lane1Workers = Array.from(
        { length: lane1Concurrency },
        async () => {
          while (admitted < max) {
            if (controller.signal.aborted || paused) break;
            admitted++;
            const step = await this.claimAndStartTarget(
              jobId,
              { ...options, boot_id: bootId },
              maxRetries,
              retryDelay,
              batch,
            );
            if (step.kind === "empty") break;
            if (step.kind === "result") {
              results.push(step.result);
              continue;
            }
            const claimed = {
              target: step.target,
              attemptId: step.attemptId,
              previousAttempts: step.previousAttempts,
            };
            try {
              if (controller.signal.aborted || paused)
                throw new QueueInterruptedError();
              const route = await handler.classify(
                claimed.target,
                controller.signal,
              );
              if (route.route === "settled") {
                results.push(
                  await this.settleClaimedSuccess(
                    jobId,
                    claimed,
                    route.disposition,
                  ),
                );
                continue;
              }
              if (route.route === "lane2") {
                if (controller.signal.aborted || paused)
                  throw new QueueInterruptedError();
                lane2Queue.push({ claimed, state: route.state });
                wakeLane2();
                continue;
              }
              if (controller.signal.aborted || paused)
                throw new QueueInterruptedError();
              const lane1 = await handler.runLane1(
                claimed.target,
                controller.signal,
              );
              if (lane1.next === "done") {
                results.push(
                  await this.settleClaimedSuccess(
                    jobId,
                    claimed,
                    lane1.disposition,
                  ),
                );
                continue;
              }
              if (controller.signal.aborted || paused)
                throw new QueueInterruptedError();
              lane2Queue.push({ claimed, state: lane1.state });
              wakeLane2();
            } catch (error) {
              if (error instanceof QueuePausedError) {
                paused = true;
                wakeAllLane2();
              }
              results.push(
                await this.settleClaimedFailure(
                  jobId,
                  claimed,
                  error,
                  maxRetries,
                  retryDelay,
                  batch,
                ),
              );
            }
          }
        },
      );
      const lane2Workers = Array.from(
        { length: lane2Concurrency },
        async () => {
          for (;;) {
            if (controller.signal.aborted || paused) break;
            const entry = lane2Queue.shift();
            if (!entry) {
              if (lane1Finished) break;
              await new Promise<void>((resolve) => {
                lane2Waiters.push(resolve);
              });
              continue;
            }
            try {
              if (controller.signal.aborted || paused)
                throw new QueueInterruptedError();
              const disposition = await handler.runLane2(
                entry.claimed.target,
                entry.state,
                controller.signal,
              );
              results.push(
                await this.settleClaimedSuccess(
                  jobId,
                  entry.claimed,
                  disposition,
                ),
              );
            } catch (error) {
              if (error instanceof QueuePausedError) {
                paused = true;
                wakeAllLane2();
              }
              results.push(
                await this.settleClaimedFailure(
                  jobId,
                  entry.claimed,
                  error,
                  maxRetries,
                  retryDelay,
                  batch,
                ),
              );
            }
          }
        },
      );
      const lane1Promise = Promise.allSettled(lane1Workers);
      const lane2Promise = Promise.allSettled(lane2Workers);
      const lane1Settled = await lane1Promise;
      lane1Finished = true;
      wakeAllLane2();
      const lane2Settled = await lane2Promise;
      while (lane2Queue.length > 0) {
        const entry = lane2Queue.shift()!;
        if (paused) {
          await this.repository.updateTarget(
            entry.claimed.target.target_id,
            "queued",
            "pending",
          );
          await this.repository.finishAttempt(
            entry.claimed.attemptId,
            "interrupted",
            new Date().toISOString(),
            null,
            null,
          );
          results.push({
            target_id: entry.claimed.target.target_id,
            outcome: "interrupted",
            failure: null,
          });
        } else {
          results.push(
            await this.settleClaimedFailure(
              jobId,
              entry.claimed,
              new QueueInterruptedError(),
              maxRetries,
              retryDelay,
              batch,
            ),
          );
        }
      }
      const failed = [...lane1Settled, ...lane2Settled].find(
        (r) => r.status === "rejected",
      );
      if (failed?.status === "rejected") throw failed.reason;
      await this.finalizeJob(jobId);
    } finally {
      options.signal?.removeEventListener("abort", abort);
      await this.repository.releaseLease(leaseId);
    }
    return Object.freeze(results);
  }
}

export class ExecutionSchedulerError extends Error {
  readonly code = "execution-scheduler" as const;
  constructor(readonly reason: "workspace-busy" | "concurrency-limit") {
    super("execution scheduler is busy");
    this.name = "ExecutionSchedulerError";
  }
}

/**
 * Bounded in-process scheduler for independent durable jobs. A Browser
 * workspace has one active run at a time; jobs on different workspaces may
 * progress concurrently up to the configured process limit. Durable leases
 * remain the source of truth, so a restart still goes through queue recovery.
 */
export class ExecutionScheduler {
  private readonly active = new Map<
    string,
    Promise<readonly ExecutionRunResult[]>
  >();

  constructor(
    private readonly queue: ExecutionQueue,
    private readonly maxConcurrent = 4,
  ) {
    if (
      !Number.isSafeInteger(maxConcurrent) ||
      maxConcurrent < 1 ||
      maxConcurrent > 64
    )
      throw new TypeError("execution scheduler bound is invalid");
  }

  activeWorkspaces(): readonly string[] {
    return Object.freeze([...this.active.keys()].sort());
  }

  async run(
    jobId: string,
    handler: ExecutionTargetHandler,
    options: Parameters<ExecutionQueue["runUntilIdle"]>[2] & {
      readonly workspace_id?: string | null;
    } = {},
  ): Promise<readonly ExecutionRunResult[]> {
    const workspace = options.workspace_id ?? `job:${jobId}`;
    if (
      typeof workspace !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/u.test(workspace)
    )
      throw new TypeError("execution workspace is invalid");
    if (this.active.has(workspace))
      throw new ExecutionSchedulerError("workspace-busy");
    if (this.active.size >= this.maxConcurrent)
      throw new ExecutionSchedulerError("concurrency-limit");
    const run = this.queue.runUntilIdle(jobId, handler, {
      ...options,
      workspace_id: workspace,
    });
    this.active.set(workspace, run);
    try {
      return await run;
    } finally {
      if (this.active.get(workspace) === run) this.active.delete(workspace);
    }
  }
}

/** Expands a frozen Literature selector into stable durable targets. */
export class ExecutionJobService {
  constructor(
    private readonly repository: ExecutionRepository,
    private readonly completion: DatabaseCompletionService,
    private readonly library: Pick<LiteratureQueryService, "detail"> &
      Partial<Pick<LiteratureQueryService, "pdfSelection" | "parseSelection">>,
    private readonly writes?: CatalogWriteAdmission,
    private readonly drafts?: Pick<DraftBackfillService, "create">,
  ) {}

  create(
    input: Omit<CreateExecutionJobInput, "selector"> & {
      readonly selector: LiteratureSelector;
      readonly goal?: "pdf" | "parser" | "draft";
      readonly include_older_method?: boolean;
      readonly parse_only?: boolean;
    },
  ) {
    return this.writes
      ? this.writes.run(() => this.createOwned(input))
      : this.createOwned(input);
  }
  private async createOwned(
    input: Omit<CreateExecutionJobInput, "selector"> & {
      readonly selector: LiteratureSelector;
      readonly goal?: "pdf" | "parser" | "draft";
      readonly include_older_method?: boolean;
      readonly parse_only?: boolean;
    },
  ) {
    if (input.goal === "draft") {
      if (!this.drafts) throw new TypeError("draft completion is unavailable");
      return this.drafts.create({
        ...input,
        selector: parseAcquirePdfSelector(input.selector),
        include_older_method: input.include_older_method ?? false,
      });
    }
    const {
      selector,
      goal = "parser",
      parse_only = false,
      ...jobInput
    } = input;
    if (
      parse_only &&
      (goal !== "parser" ||
        (selector.kind !== "query" && selector.kind !== "literatures"))
    )
      throw new TypeError("parse selector is invalid");
    if (parse_only && !this.library.parseSelection)
      throw new TypeError("parse selection is unavailable");
    const policyForCount = (count: number) =>
      jobInput.policy.max_attempts === undefined &&
      (goal === "pdf" || parse_only)
        ? {
            ...jobInput.policy,
            max_attempts: Math.max(
              normalizeExecutionPolicy({}).max_attempts,
              count,
            ),
          }
        : jobInput.policy;
    const admissionPolicy = async (count: number, scoped: boolean) => {
      const policy = normalizeExecutionPolicy(policyForCount(count));
      return {
        policy,
        policy_version: scoped
          ? `${jobInput.policy_version}:${await sha256(canonicalJsonBytes(policy))}`
          : jobInput.policy_version,
      };
    };
    const jobId =
      jobInput.job_id ??
      `job-${(
        await sha256(
          canonicalJsonBytes({ idempotency_key: jobInput.idempotency_key }),
        )
      ).slice(0, 32)}`;
    const existing = await this.repository.getJob(jobId);
    if (existing) {
      const saved = existing.selector as {
        selector?: unknown;
        goal?: unknown;
        scope?: IntakeTaskScope;
        parse_only?: boolean;
      };
      const savedPolicy = await admissionPolicy(
        saved.scope?.counts.process ?? 0,
        saved.scope !== undefined,
      );
      if (
        existing.idempotency_key !== jobInput.idempotency_key ||
        existing.target_kind !== jobInput.target_kind ||
        existing.policy_version !== savedPolicy.policy_version ||
        saved.goal !== goal ||
        Boolean(saved.parse_only) !== parse_only ||
        !Buffer.from(canonicalJsonBytes(saved.selector)).equals(
          Buffer.from(canonicalJsonBytes(selector)),
        )
      )
        throw new TypeError("execution job idempotency conflict");
      return this.repository.createJob({
        ...jobInput,
        job_id: jobId,
        selector: existing.selector,
        ...savedPolicy,
      });
    }
    const selection = parse_only
      ? await this.library.parseSelection!(parseAcquirePdfSelector(selector))
      : goal === "pdf" &&
          this.library.pdfSelection &&
          (selector.kind === "query" || selector.kind === "literatures")
        ? await this.library.pdfSelection(parseAcquirePdfSelector(selector))
        : null;
    const scope: IntakeTaskScope | null = selection
      ? parseIntakeTaskScope({
          selector: parseAcquirePdfSelector(selector),
          counts: selection.counts,
        })
      : null;
    const frozen: readonly FrozenCompletionTarget[] = selection
      ? selection.items.map((item) => ({
          target: { kind: "literature", literature_id: item.literature_id },
          candidates: [item.literature_id],
          clear_exhaustion: goal === "pdf" && selector.kind === "literatures",
        }))
      : await this.completion.freezeRequest({
          selector,
          goal: goal === "pdf" ? "ASSET_READY" : "PARSER_RESULT_READY",
        });
    if (!selection && frozen.length > 10_000)
      throw new TypeError("execution selector is too large");
    const targetInputs: ExecutionTarget[] = [];
    for (const [ordinal, item] of frozen.entries()) {
      const digest = await sha256(
        canonicalJsonBytes({
          job_id: jobId,
          target: item.target,
          ordinal,
        }),
      );
      targetInputs.push({
        target_id: `target-${digest.slice(0, 32)}`,
        job_id: jobId,
        ordinal,
        literature_id: item.candidates[0] ?? null,
        version_role: selection
          ? selection.items[ordinal]!.version_role
          : (await this.library.detail(item.candidates[0]!)).literature
              .version_role,
        stage: "queued",
        disposition: "pending",
        next_eligible_at: null,
      });
    }
    return this.repository.createJob({
      ...jobInput,
      job_id: jobId,
      selector: {
        schema_version: 2,
        goal,
        ...(parse_only ? { parse_only: true } : {}),
        selector,
        frozen_targets: frozen,
        ...(scope ? { scope } : {}),
      },
      targets: targetInputs,
      ...(await admissionPolicy(
        selection?.counts.process ?? 0,
        selection !== null,
      )),
    });
  }
}

export interface ExecutionTaskRuntime {
  readonly completion: DatabaseCompletionService;
  readonly drafts?: Pick<DraftBackfillService, "run">;
}

/**
 * Adapts the complete Entry operation to the existing durable Job wire. The
 * operation owns cohort and report decisions; Jobs own leases, budgets,
 * attempts, policy snapshots and events.
 */
export class ExecutionTaskService {
  constructor(
    private readonly repository: ExecutionRepository,
    _queue: ExecutionQueue,
    private readonly runtime: ExecutionTaskRuntime,
  ) {
    // Keep the existing public constructor wire. The complete Entry operation
    // now owns target execution, while this service owns its durable records.
    void _queue;
  }

  runJob(
    jobId: string,
    options: Parameters<ExecutionQueue["runUntilIdle"]>[2] = {},
  ): Promise<readonly ExecutionRunResult[]> {
    return this.repository.withRuntime(() =>
      this.repository.withOrigin(jobId, () => this.runJobOwned(jobId, options)),
    );
  }

  private async runJobOwned(
    jobId: string,
    options: ExecutionBatchRunOptions,
  ): Promise<readonly ExecutionRunResult[]> {
    const job = await this.repository.getJob(jobId);
    if (!job) throw new TypeError("execution job is unavailable");
    if (!["queued", "running"].includes(job.status)) return [];
    if (
      job.selector &&
      typeof job.selector === "object" &&
      "goal" in job.selector &&
      job.selector.goal === "draft"
    ) {
      if (!this.runtime.drafts)
        throw new TypeError("draft completion is unavailable");
      return this.runtime.drafts.run(jobId, job.selector, options);
    }
    const max =
      options.max_targets ??
      (job.selector &&
      typeof job.selector === "object" &&
      "scope" in job.selector
        ? Number.MAX_SAFE_INTEGER
        : 1000);
    if (!Number.isSafeInteger(max) || max < 1 || max > Number.MAX_SAFE_INTEGER)
      throw new TypeError("execution queue bound is invalid");
    const maxRetries = Math.min(options.max_retries ?? 100, 100);
    const retryDelay = options.retry_delay_ms ?? 0;
    if (
      !Number.isSafeInteger(maxRetries) ||
      maxRetries < 0 ||
      !Number.isSafeInteger(retryDelay) ||
      retryDelay < 0 ||
      retryDelay > 86_400_000
    )
      throw new TypeError("execution retry bounds are invalid");
    const counts = await this.repository.targetStageCounts(jobId);
    const snapshot = decodeCompletionHeader(job.selector, counts.total);
    const eligibleAt = options.now ?? new Date().toISOString();
    const eligible: ExecutionTarget[] = [];
    const selectedTargets = new Map<string, FrozenCompletionTarget>();
    if (counts.queued > 0) {
      let afterOrdinal = -1;
      while (eligible.length < max) {
        const pageLimit = Math.min(1000, max - eligible.length);
        const page = await this.repository.listTargetsPage(jobId, {
          afterOrdinal,
          limit: pageLimit,
          stage: "queued",
          eligibleAt,
        });
        if (!page.length) break;
        for (const row of page) {
          selectedTargets.set(
            row.target_id,
            decodeCompletionTarget(snapshot, row),
          );
          eligible.push(row);
        }
        afterOrdinal = page.at(-1)!.ordinal;
        if (page.length < pageLimit) break;
      }
    }
    if (!eligible.length) {
      await this.finalize(jobId);
      return [];
    }
    const policy = await this.repository.getPolicy(jobId);
    const budget = await this.repository.getBudget(jobId);
    if (!policy || !budget)
      throw new TypeError("execution policy is unavailable");
    const leaseId = `lease-${randomUUID()}`;
    await this.repository.acquireLease({
      lease_id: leaseId,
      job_id: jobId,
      workspace_id: options.workspace_id ?? null,
      boot_id: options.boot_id ?? randomUUID(),
      control_epoch: 0,
      acquired_at: new Date().toISOString(),
      released_at: null,
    });
    try {
      // The operator may pause or cancel between the initial read and lease.
      const leaseStatus = await this.repository.getJobStatus(jobId);
      if (!leaseStatus || !["queued", "running"].includes(leaseStatus))
        return [];
      const available = Math.max(0, budget.max_attempts - budget.attempts);
      const admitted = eligible.slice(0, available);
      const selected = admitted.map(
        (row) => selectedTargets.get(row.target_id)!,
      );
      const selectedRows = new Map(
        selected.map((item, index) => [
          targetKey(item.target),
          admitted[index]!,
        ]),
      );
      const attemptIds = new Map<string, string>();
      const settled = new Map<string, ExecutionRunResult>();
      const report = selected.length
        ? await this.runtime.completion.runFrozen(selected, snapshot.goal, {
            signal: options.signal,
            on_target_start: async (target) => {
              const row = selectedRows.get(targetKey(target));
              if (!row)
                throw new TypeError("frozen execution target is unavailable");
              // The durable claim atomically checks queued/running status and
              // changes the first queued Job to running. A pause/cancel wins
              // by refusing this target before budget or attempt creation.
              const claimed = await this.repository.claimTarget(
                jobId,
                eligibleAt,
                row.target_id,
              );
              if (!claimed) return false;
              const claim = await this.repository.consumeBudget(jobId, {
                attempts: 1,
                network_bytes: 0,
                model_calls: 0,
              });
              if (!claim.accepted)
                throw new TypeError(
                  "execution attempt budget changed during admission",
                );
              const attemptId = `attempt-${randomUUID()}`;
              await this.repository.startAttempt({
                attempt_id: attemptId,
                target_id: row.target_id,
                stage: "acquisition",
                status: "running",
                started_at: new Date().toISOString(),
                finished_at: null,
                failure: null,
                usage: null,
              });
              attemptIds.set(row.target_id, attemptId);
              await this.event(jobId, "attempt-started", {
                target_id: row.target_id,
                attempt_id: attemptId,
              });
              return true;
            },
            on_pdf_source_result: async (target, result) => {
              const row = selectedRows.get(targetKey(target));
              if (!row)
                throw new TypeError("PDF publication target is unavailable");
              await this.event(jobId, "pdf-source-result", {
                target_id: row.target_id,
                attempt_id: attemptIds.get(row.target_id),
                result,
              });
            },
            on_acquisition_attempt: async (target, literatureId, attempt) => {
              const row = selectedRows.get(targetKey(target));
              if (!row)
                throw new TypeError("acquisition trace target is unavailable");
              await this.event(jobId, "acquisition-attempt", {
                target_id: row.target_id,
                attempt_id: attemptIds.get(row.target_id),
                literature_id: literatureId,
                attempt,
              });
            },
            on_target_finish: async (target, outcome) => {
              const key = targetKey(target);
              const row = selectedRows.get(key);
              if (!row)
                throw new TypeError("frozen execution target is unavailable");
              const result = await this.settleTarget(
                jobId,
                row,
                attemptIds.get(row.target_id) ?? null,
                outcome,
                snapshot.goal,
                Math.min(policy.max_retries, maxRetries),
                retryDelay,
              );
              settled.set(row.target_id, result.result);
              return result.stopAdmission;
            },
          })
        : null;
      // A failed settlement hook is converted by Entry to an operation failure.
      // Give its attempt a stable terminal record if the repository is still
      // available; do not leave a running attempt merely because UX failed.
      if (report) {
        for (const failed of report.failed) {
          const row = selectedRows.get(targetKey(failed.target));
          if (!row || settled.has(row.target_id)) continue;
          const result = await this.finishFailedSettlement(
            jobId,
            row,
            attemptIds.get(row.target_id) ?? null,
            failed.failure,
          );
          settled.set(row.target_id, result);
        }
      }
      const results: ExecutionRunResult[] = admitted.flatMap((row) => {
        const result = settled.get(row.target_id);
        return result ? [result] : [];
      });
      if (report?.end.kind === "failed")
        await this.repository.updateJobIfActive(
          jobId,
          "failed",
          new Date().toISOString(),
        );
      else if (report?.end.kind === "interrupted") {
        if (
          options.signal?.aborted ||
          (await this.repository.targetStageCounts(jobId)).queued === 0
        )
          await this.repository.updateJobIfActive(
            jobId,
            "interrupted",
            new Date().toISOString(),
          );
      } else if (report?.end.kind === "finished" || !report) {
        const postStatus = await this.repository.getJobStatus(jobId);
        if (!postStatus || !["queued", "running"].includes(postStatus))
          return Object.freeze(results);
        for (const row of eligible.slice(available)) {
          const failure = {
            code: "execution-budget-exhausted",
            reason: "The frozen job attempt budget is exhausted.",
            action: "Create a new job with an explicitly reviewed policy.",
            retryable: false,
          };
          await this.repository.updateTarget(
            row.target_id,
            "skipped",
            "skipped",
          );
          await this.event(jobId, "target-budget-exhausted", {
            target_id: row.target_id,
            failure,
          });
          results.push({
            target_id: row.target_id,
            outcome: "skipped",
            failure,
          });
        }
        await this.finalize(jobId);
      }
      return Object.freeze(results);
    } finally {
      await this.repository.releaseLease(leaseId);
    }
  }

  private async settleTarget(
    jobId: string,
    row: ExecutionTarget,
    attemptId: string | null,
    outcome: DatabaseCompletionTargetOutcome,
    goal: BatchGoal,
    maxRetries: number,
    retryDelay: number,
  ): Promise<{ result: ExecutionRunResult; stopAdmission: boolean }> {
    const failure =
      outcome.failure ??
      (outcome.partition === "interrupted"
        ? {
            code: "execution-interrupted",
            reason: "The execution target did not complete.",
            action: "Retry the target after inspecting its persisted attempt.",
            retryable: true,
          }
        : outcome.partition === "completed" ||
            (outcome.partition === "skipped" &&
              outcome.skipped_reason !== "manual-pdf-required")
          ? null
          : completionFallback(goal));
    const active = ["queued", "running"].includes(
      (await this.repository.getJob(jobId))!.status,
    );
    let result: ExecutionRunResult;
    let stage: ExecutionTarget["stage"];
    let disposition: ExecutionTarget["disposition"];
    let attemptStatus: ExecutionAttempt["status"];
    let eventKind: string;
    const stopAdmission = !active;
    let nextEligibleAt: string | null = null;
    if (outcome.partition === "completed") {
      result = {
        target_id: row.target_id,
        outcome: "completed",
        failure: null,
      };
      stage = "completed";
      disposition = "completed";
      attemptStatus = "completed";
      eventKind = "attempt-completed";
    } else if (outcome.operation_failure) {
      result = { target_id: row.target_id, outcome: "failed", failure };
      stage = "failed";
      disposition = "failed";
      attemptStatus = "failed";
      eventKind = "attempt-failed";
    } else if (outcome.partition === "interrupted") {
      const previousAttempts = (
        await this.repository.listAttempts(row.target_id)
      ).length;
      const retry = active && previousAttempts <= maxRetries;
      result = { target_id: row.target_id, outcome: "interrupted", failure };
      stage = retry ? "queued" : "interrupted";
      disposition = retry ? "pending" : "interrupted";
      attemptStatus = "interrupted";
      eventKind = retry ? "attempt-retry-scheduled" : "attempt-interrupted";
      nextEligibleAt = retry
        ? new Date(Date.now() + retryDelay).toISOString()
        : null;
    } else if (outcome.partition === "skipped" && failure === null) {
      result = { target_id: row.target_id, outcome: "skipped", failure: null };
      stage = "skipped";
      disposition = "skipped";
      attemptStatus = "completed";
      eventKind = "attempt-skipped";
    } else {
      // Runs never pause or open interventions for blocked targets (ADR 0079):
      // exhausted targets settle as skipped(manual-pdf-required) and browser
      // failures settle immediately with their stable failure so the job moves
      // on to the next paper.
      result = {
        target_id: row.target_id,
        outcome: "skipped",
        failure,
      };
      stage = "skipped";
      disposition = "skipped";
      attemptStatus = "completed";
      eventKind = "attempt-skipped";
    }
    await this.repository.updateTarget(
      row.target_id,
      stage,
      disposition,
      nextEligibleAt,
    );
    if (attemptId) {
      await this.repository.finishAttempt(
        attemptId,
        attemptStatus,
        new Date().toISOString(),
        attemptStatus === "completed" && result.outcome === "completed"
          ? null
          : failure,
        null,
      );
      await this.event(jobId, eventKind, {
        target_id: row.target_id,
        attempt_id: attemptId,
        failure: result.outcome === "completed" ? null : failure,
        skipped_reason: outcome.skipped_reason,
      });
    }
    return { result, stopAdmission };
  }

  private async finishFailedSettlement(
    jobId: string,
    row: ExecutionTarget,
    attemptId: string | null,
    failure: StableFailure,
  ): Promise<ExecutionRunResult> {
    await this.repository.updateTarget(row.target_id, "failed", "failed");
    if (attemptId) {
      await this.repository.finishAttempt(
        attemptId,
        "failed",
        new Date().toISOString(),
        failure,
        null,
      );
      await this.event(jobId, "attempt-failed", {
        target_id: row.target_id,
        attempt_id: attemptId,
        failure,
      });
    }
    return { target_id: row.target_id, outcome: "failed", failure };
  }

  private async event(
    jobId: string,
    kind: string,
    payload: unknown,
  ): Promise<void> {
    await this.repository.appendEvent({
      event_id: `event-${randomUUID()}`,
      job_id: jobId,
      sequence: -1,
      kind,
      payload,
      created_at: new Date().toISOString(),
    });
  }

  private async finalize(jobId: string): Promise<void> {
    const status = await this.repository.getJobStatus(jobId);
    if (
      !status ||
      ["paused", "cancelled", "failed", "interrupted"].includes(status)
    )
      return;
    const counts = await this.repository.targetStageCounts(jobId);
    if (
      counts.queued > 0 ||
      counts.acquisition > 0 ||
      counts.parsing > 0 ||
      counts.analysis > 0 ||
      counts.literature > 0
    )
      return;
    await this.repository.updateJobIfActive(
      jobId,
      counts.failed > 0 ? "failed" : "completed",
      new Date().toISOString(),
    );
  }
}

function targetKey(target: CompletionTarget): string {
  return target.kind === "literature"
    ? `literature:${target.literature_id}`
    : `meta-literature:${target.meta_literature_id}`;
}

function completionFallback(goal: BatchGoal): StableFailure {
  return goal === "ASSET_READY"
    ? {
        code: "pdf-acquisition-required",
        reason: "No durable primary PDF is available for this target.",
        action: "Provide a verified PDF or run an admitted acquisition route.",
        retryable: false,
      }
    : {
        code: "parser-completion-unavailable",
        reason:
          "The target cannot continue without the configured completion services.",
        action: "Configure raw Parsing, then resume the task.",
        retryable: false,
      };
}

type CompletionSnapshotHeader =
  | { readonly goal: BatchGoal; readonly version: 1 }
  | {
      readonly goal: BatchGoal;
      readonly version: 2;
      readonly frozen_targets: readonly unknown[];
    };

function decodeCompletionHeader(
  selector: unknown,
  totalTargets: number,
): CompletionSnapshotHeader {
  const source =
    selector && typeof selector === "object" && !Array.isArray(selector)
      ? (selector as Record<string, unknown>)
      : {};
  if (source.goal !== "pdf" && source.goal !== "parser")
    throw new TypeError("execution completion goal is unsupported");
  const goal: BatchGoal =
    source.goal === "pdf" ? "ASSET_READY" : "PARSER_RESULT_READY";
  if (source.schema_version === undefined || source.schema_version === 1)
    return { goal, version: 1 };
  if (source.schema_version !== 2)
    throw new TypeError("execution selector version is unsupported");
  if (
    !Array.isArray(source.frozen_targets) ||
    source.frozen_targets.length !== totalTargets
  )
    throw new TypeError("frozen execution targets are invalid");
  return {
    goal,
    version: 2,
    frozen_targets: source.frozen_targets,
  };
}

function decodeCompletionTarget(
  header: CompletionSnapshotHeader,
  row: ExecutionTarget,
): FrozenCompletionTarget {
  if (header.version === 1) {
    if (!row.literature_id)
      throw new TypeError("legacy execution target is invalid");
    const id = parseLiteratureId(row.literature_id);
    return {
      target: { kind: "literature", literature_id: id },
      candidates: [id],
      // v1 Jobs never cleared a prior automatic exhaustion fact.
      clear_exhaustion: false,
    };
  }
  const value = header.frozen_targets[row.ordinal];
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("frozen execution target is invalid");
  const item = value as Record<string, unknown>;
  const raw = item.target as Record<string, unknown>;
  if (
    !raw ||
    typeof raw !== "object" ||
    !Array.isArray(item.candidates) ||
    item.candidates.length === 0 ||
    typeof item.clear_exhaustion !== "boolean"
  )
    throw new TypeError("frozen execution target is invalid");
  const target: CompletionTarget =
    raw.kind === "literature"
      ? {
          kind: "literature",
          literature_id: parseLiteratureId(raw.literature_id),
        }
      : raw.kind === "meta-literature"
        ? {
            kind: "meta-literature",
            meta_literature_id: parseMetaLiteratureId(raw.meta_literature_id),
          }
        : (() => {
            throw new TypeError("frozen execution target is invalid");
          })();
  const candidates = item.candidates.map((id: unknown) =>
    parseLiteratureId(id),
  );
  if (row.literature_id !== candidates[0])
    throw new TypeError(
      "frozen execution target does not match its durable row",
    );
  return { target, candidates, clear_exhaustion: item.clear_exhaustion };
}

export class QueueInterruptedError extends Error {
  constructor() {
    super("execution interrupted");
    this.name = "QueueInterruptedError";
  }
}
