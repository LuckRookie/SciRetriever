import {
  SqliteWorkerError,
  type ExecutionAttempt,
  type ExecutionAttemptStage,
  type ExecutionAttemptStatus,
  type ExecutionBudget,
  type ExecutionEvent,
  type ExecutionIntervention,
  type ExecutionJob,
  type ExecutionJobStatus,
  type ExecutionPolicySnapshot,
  type ExecutionTarget,
  type ExecutionTargetStage,
} from "./worker.js";

/** Checks what the catalog tells of jobs, before anybody relies on it. */
export const executionJobStatuses = new Set<ExecutionJobStatus>([
  "queued",
  "running",
  "paused",
  "cancelled",
  "completed",
  "failed",
  "interrupted",
]);
export const executionTargetStages = new Set<ExecutionTargetStage>([
  "queued",
  "acquisition",
  "parsing",
  "analysis",
  "literature",
  "completed",
  "failed",
  "skipped",
  "interrupted",
]);
const executionAttemptStages = new Set<ExecutionAttemptStage>([
  "acquisition",
  "parsing",
  "analysis",
  "literature",
]);
export const executionAttemptStatuses = new Set<ExecutionAttemptStatus>([
  "running",
  "completed",
  "failed",
  "interrupted",
  "unknown",
]);
export function executionText(value: unknown, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new SqliteWorkerError();
  return value;
}
export function parseExecutionJob(value: unknown): ExecutionJob {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SqliteWorkerError();
  const job = value as Partial<ExecutionJob>;
  if (
    typeof job.job_id !== "string" ||
    typeof job.target_kind !== "string" ||
    !["literature", "selector", "discovery"].includes(job.target_kind) ||
    typeof job.policy_version !== "string" ||
    typeof job.status !== "string" ||
    !executionJobStatuses.has(job.status as ExecutionJobStatus) ||
    typeof job.idempotency_key !== "string" ||
    typeof job.created_at !== "string" ||
    (job.finished_at !== null && typeof job.finished_at !== "string")
  )
    throw new SqliteWorkerError();
  executionText(job.job_id);
  executionText(job.policy_version);
  executionText(job.idempotency_key);
  executionText(job.created_at, 64);
  if (job.finished_at !== null) executionText(job.finished_at, 64);
  return {
    job_id: job.job_id,
    target_kind: job.target_kind as ExecutionJob["target_kind"],
    selector: job.selector,
    policy_version: job.policy_version,
    status: job.status as ExecutionJobStatus,
    idempotency_key: job.idempotency_key,
    created_at: job.created_at,
    finished_at: job.finished_at,
  };
}
export function parseExecutionTarget(value: unknown): ExecutionTarget {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SqliteWorkerError();
  const target = value as Partial<ExecutionTarget>;
  if (
    typeof target.target_id !== "string" ||
    typeof target.job_id !== "string" ||
    !Number.isSafeInteger(target.ordinal) ||
    (target.ordinal as number) < 0 ||
    (target.literature_id !== null &&
      typeof target.literature_id !== "string") ||
    (target.version_role !== null &&
      !["published", "accepted-manuscript", "preprint", "other"].includes(
        target.version_role as string,
      )) ||
    typeof target.stage !== "string" ||
    !executionTargetStages.has(target.stage as ExecutionTargetStage) ||
    (target.disposition !== null &&
      !["pending", "completed", "failed", "skipped", "interrupted"].includes(
        target.disposition as string,
      )) ||
    (target.next_eligible_at !== null &&
      typeof target.next_eligible_at !== "string")
  )
    throw new SqliteWorkerError();
  executionText(target.target_id);
  executionText(target.job_id);
  return target as ExecutionTarget;
}
export function parseExecutionAttempt(value: unknown): ExecutionAttempt {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SqliteWorkerError();
  const attempt = value as Partial<ExecutionAttempt>;
  if (
    typeof attempt.attempt_id !== "string" ||
    typeof attempt.target_id !== "string" ||
    typeof attempt.stage !== "string" ||
    !executionAttemptStages.has(attempt.stage as ExecutionAttemptStage) ||
    typeof attempt.status !== "string" ||
    !executionAttemptStatuses.has(attempt.status as ExecutionAttemptStatus) ||
    typeof attempt.started_at !== "string" ||
    (attempt.finished_at !== null && typeof attempt.finished_at !== "string") ||
    (attempt.failure !== null &&
      (!attempt.failure ||
        typeof attempt.failure.code !== "string" ||
        typeof attempt.failure.reason !== "string" ||
        typeof attempt.failure.action !== "string" ||
        typeof attempt.failure.retryable !== "boolean"))
  )
    throw new SqliteWorkerError();
  executionText(attempt.attempt_id);
  executionText(attempt.target_id);
  executionText(attempt.started_at, 64);
  if (attempt.finished_at !== null) executionText(attempt.finished_at, 64);
  return attempt as ExecutionAttempt;
}
const POLICY_KEYS = new Set([
  "max_retries",
  "max_attempts",
  "max_network_bytes",
  "max_model_calls",
]);
const LEGACY_POLICY_KEYS = new Set([
  ...POLICY_KEYS,
  "mode",
  "intervention_timeout_ms",
]);
export function parseExecutionPolicy(
  value: unknown,
  allowLegacy = false,
): ExecutionPolicySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SqliteWorkerError();
  const policy = value as Record<string, unknown>;
  const allowed = allowLegacy ? LEGACY_POLICY_KEYS : POLICY_KEYS;
  if (Object.keys(policy).some((key) => !allowed.has(key)))
    throw new SqliteWorkerError();
  if (
    !Number.isSafeInteger(policy.max_retries) ||
    (policy.max_retries as number) < 0 ||
    (policy.max_retries as number) > 100 ||
    !Number.isSafeInteger(policy.max_attempts) ||
    (policy.max_attempts as number) < 1 ||
    (policy.max_attempts as number) > 100000 ||
    !Number.isSafeInteger(policy.max_network_bytes) ||
    (policy.max_network_bytes as number) < 1 ||
    (policy.max_network_bytes as number) > 1_099_511_627_776 ||
    !Number.isSafeInteger(policy.max_model_calls) ||
    (policy.max_model_calls as number) < 0 ||
    (policy.max_model_calls as number) > 100000
  )
    throw new SqliteWorkerError();
  return {
    max_retries: policy.max_retries as number,
    max_attempts: policy.max_attempts as number,
    max_network_bytes: policy.max_network_bytes as number,
    max_model_calls: policy.max_model_calls as number,
  };
}
export function parseExecutionBudget(value: unknown): ExecutionBudget {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SqliteWorkerError();
  const budget = value as Partial<ExecutionBudget>;
  if (
    typeof budget.job_id !== "string" ||
    !Number.isSafeInteger(budget.max_attempts) ||
    !Number.isSafeInteger(budget.max_network_bytes) ||
    !Number.isSafeInteger(budget.max_model_calls) ||
    !Number.isSafeInteger(budget.attempts) ||
    !Number.isSafeInteger(budget.network_bytes) ||
    !Number.isSafeInteger(budget.model_calls) ||
    typeof budget.updated_at !== "string"
  )
    throw new SqliteWorkerError();
  executionText(budget.job_id);
  executionText(budget.updated_at, 64);
  return budget as ExecutionBudget;
}
export function parseExecutionIntervention(
  value: unknown,
): ExecutionIntervention {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SqliteWorkerError();
  const intervention = value as Partial<ExecutionIntervention>;
  if (
    typeof intervention.intervention_id !== "string" ||
    typeof intervention.job_id !== "string" ||
    (intervention.target_id !== null &&
      typeof intervention.target_id !== "string") ||
    !["never", "notify", "pause"].includes(intervention.mode as string) ||
    !["open", "resolved", "expired", "declined"].includes(
      intervention.status as string,
    ) ||
    !intervention.failure ||
    typeof intervention.failure.code !== "string" ||
    typeof intervention.failure.reason !== "string" ||
    typeof intervention.failure.action !== "string" ||
    typeof intervention.failure.retryable !== "boolean" ||
    typeof intervention.created_at !== "string" ||
    typeof intervention.expires_at !== "string" ||
    (intervention.resolved_at !== null &&
      typeof intervention.resolved_at !== "string")
  )
    throw new SqliteWorkerError();
  for (const text of [
    intervention.intervention_id,
    intervention.job_id,
    intervention.created_at,
    intervention.expires_at,
  ])
    executionText(text, 256);
  if (intervention.target_id !== null) executionText(intervention.target_id);
  return intervention as ExecutionIntervention;
}
export function validateExecutionEvent(event: ExecutionEvent): void {
  if (
    !event ||
    typeof event.event_id !== "string" ||
    typeof event.job_id !== "string" ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence < -1 ||
    typeof event.kind !== "string" ||
    typeof event.created_at !== "string"
  )
    throw new SqliteWorkerError();
  executionText(event.event_id);
  executionText(event.job_id);
  executionText(event.kind);
  executionText(event.created_at, 64);
}
