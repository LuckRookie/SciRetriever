import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { literatureWithdrawn }: typeof import("./intake-visibility.js") =
  await import(new URL("./intake-visibility" + suffix, import.meta.url).href);
const { FREEZING_STALE_MS }: typeof import("./errors.js") = await import(
  new URL("./errors" + suffix, import.meta.url).href
);

const MAX_PAGE_TARGETS = 2000;
const VALID_ROLES = new Set([
  "published",
  "accepted-manuscript",
  "preprint",
  "other",
]);
const VALID_STAGES = new Set([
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
const VALID_DISPOSITIONS = new Set([
  "pending",
  "completed",
  "failed",
  "skipped",
  "interrupted",
]);

function fail(message = "execution-targets-batch-invalid"): never {
  throw new Error(message);
}

function tx<T>(db: DatabaseSync, action: () => T): T {
  if (db.isTransaction) return action();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export interface ExecutionTargetRowInput {
  readonly target_id: string;
  readonly job_id: string;
  readonly ordinal: number;
  readonly literature_id: string | null;
  readonly version_role: string | null;
  readonly stage: string;
  readonly disposition: string | null;
  readonly next_eligible_at: string | null;
}

export function putExecutionTargetsPage(
  db: DatabaseSync,
  jobId: string,
  targets: readonly ExecutionTargetRowInput[],
): { readonly written: number } {
  if (typeof jobId !== "string" || !jobId.trim()) fail();
  if (!Array.isArray(targets) || targets.length > MAX_PAGE_TARGETS) fail();
  if (!targets.length) return { written: 0 };
  return tx(db, () => {
    const job = db
      .prepare("SELECT status,selector_json FROM execution_jobs WHERE job_id=?")
      .get(jobId);
    if (!job || job.status !== "queued") fail();
    const prior = JSON.parse(String(job.selector_json)) as Record<
      string,
      unknown
    >;
    if (prior.freezing !== true) fail();
    const insert = db.prepare(
      "INSERT INTO execution_targets(target_id,job_id,ordinal,literature_id,version_role,stage,disposition,next_eligible_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(target_id) DO NOTHING",
    );
    const verify = db.prepare(
      "SELECT job_id,ordinal,literature_id,version_role,stage,disposition,next_eligible_at FROM execution_targets WHERE target_id=?",
    );
    for (const target of targets) {
      if (
        !target ||
        typeof target.target_id !== "string" ||
        !target.target_id.trim() ||
        target.job_id !== jobId ||
        !Number.isSafeInteger(target.ordinal) ||
        target.ordinal < 0 ||
        (target.literature_id !== null &&
          (typeof target.literature_id !== "string" ||
            !target.literature_id.trim())) ||
        (target.version_role !== null &&
          !VALID_ROLES.has(target.version_role)) ||
        !VALID_STAGES.has(target.stage) ||
        (target.disposition !== null &&
          !VALID_DISPOSITIONS.has(target.disposition))
      )
        fail();
      if (target.literature_id && literatureWithdrawn(db, target.literature_id))
        fail();
      insert.run(
        target.target_id,
        target.job_id,
        target.ordinal,
        target.literature_id,
        target.version_role,
        target.stage,
        target.disposition,
        target.next_eligible_at,
      );
      const persisted = verify.get(target.target_id);
      if (
        !persisted ||
        persisted.job_id !== jobId ||
        persisted.ordinal !== target.ordinal ||
        persisted.literature_id !== target.literature_id ||
        persisted.version_role !== target.version_role ||
        persisted.stage !== target.stage ||
        persisted.disposition !== target.disposition ||
        persisted.next_eligible_at !== target.next_eligible_at
      )
        fail();
    }
    return { written: targets.length };
  });
}

export interface FinalizeFrozenJobInput {
  readonly job_id: string;
  readonly selector: unknown;
  readonly policy_version: string;
  readonly policy_sha256: string;
  readonly policy: {
    readonly max_retries: number;
    readonly max_attempts: number;
    readonly max_network_bytes: number;
    readonly max_model_calls: number;
  };
  readonly updated_at: string;
}

export function finalizeFrozenExecutionJob(
  db: DatabaseSync,
  input: FinalizeFrozenJobInput,
) {
  if (
    typeof input.job_id !== "string" ||
    !input.job_id.trim() ||
    typeof input.policy_version !== "string" ||
    !input.policy_version.trim() ||
    typeof input.policy_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(input.policy_sha256)
  )
    fail();
  return tx(db, () => {
    const existing = db
      .prepare(
        "SELECT job_id,target_kind,selector_json,status,idempotency_key,created_at,finished_at FROM execution_jobs WHERE job_id=?",
      )
      .get(input.job_id);
    if (!existing || existing.status !== "queued") fail();
    const prior = JSON.parse(String(existing.selector_json)) as Record<
      string,
      unknown
    >;
    if (prior.freezing !== true) fail();
    const policyJson = JSON.stringify(input.policy);
    db.prepare(
      "INSERT INTO execution_policy_snapshots(policy_version,policy_sha256,policy_json,frozen_at) VALUES(?,?,?,?) ON CONFLICT(policy_version) DO NOTHING",
    ).run(
      input.policy_version,
      input.policy_sha256,
      policyJson,
      String(existing.created_at),
    );
    const snapshot = db
      .prepare(
        "SELECT policy_sha256,policy_json FROM execution_policy_snapshots WHERE policy_version=?",
      )
      .get(input.policy_version);
    if (
      !snapshot ||
      snapshot.policy_sha256 !== input.policy_sha256 ||
      snapshot.policy_json !== policyJson
    )
      fail();
    const selectorJson = JSON.stringify(input.selector);
    db.prepare(
      "UPDATE execution_jobs SET selector_json=?,policy_version=? WHERE job_id=?",
    ).run(selectorJson, input.policy_version, input.job_id);
    db.prepare(
      "UPDATE execution_budgets SET max_attempts=?,max_network_bytes=?,max_model_calls=?,updated_at=? WHERE job_id=?",
    ).run(
      input.policy.max_attempts,
      input.policy.max_network_bytes,
      input.policy.max_model_calls,
      input.updated_at,
      input.job_id,
    );
    return {
      job_id: String(existing.job_id),
      target_kind: String(existing.target_kind),
      selector: JSON.parse(selectorJson),
      policy_version: input.policy_version,
      status: String(existing.status),
      idempotency_key: String(existing.idempotency_key),
      created_at: String(existing.created_at),
      finished_at:
        existing.finished_at === null ? null : String(existing.finished_at),
    };
  });
}

export function abortFreezingExecutionJob(
  db: DatabaseSync,
  jobId: string,
  olderThan?: string,
): { readonly deleted: boolean } {
  if (typeof jobId !== "string" || !jobId.trim()) fail();
  if (
    olderThan !== undefined &&
    (typeof olderThan !== "string" || !Number.isFinite(Date.parse(olderThan)))
  )
    fail();
  return tx(db, () => {
    const result =
      olderThan !== undefined
        ? db
            .prepare(
              "DELETE FROM execution_jobs WHERE job_id=? AND json_extract(selector_json,'$.freezing')=1 AND julianday(created_at)<=julianday(?)",
            )
            .run(jobId, olderThan)
        : db
            .prepare(
              "DELETE FROM execution_jobs WHERE job_id=? AND json_extract(selector_json,'$.freezing')=1",
            )
            .run(jobId);
    return { deleted: result.changes === 1 };
  });
}

export function cleanupFreezingExecutionJobs(
  db: DatabaseSync,
  now: string,
  excludeJobIds: readonly string[] = [],
): number {
  const nowMs = Date.parse(now);
  if (
    !Number.isFinite(nowMs) ||
    !Array.isArray(excludeJobIds) ||
    !excludeJobIds.every((id) => typeof id === "string")
  )
    fail();
  const cutoff = new Date(nowMs - FREEZING_STALE_MS).toISOString();
  if (excludeJobIds.length > 0)
    return Number(
      db
        .prepare(
          "DELETE FROM execution_jobs WHERE json_extract(selector_json,'$.freezing')=1 AND julianday(created_at)<=julianday(?) AND job_id NOT IN (SELECT value FROM json_each(?))",
        )
        .run(cutoff, JSON.stringify(excludeJobIds)).changes,
    );
  return Number(
    db
      .prepare(
        "DELETE FROM execution_jobs WHERE json_extract(selector_json,'$.freezing')=1 AND julianday(created_at)<=julianday(?)",
      )
      .run(cutoff).changes,
  );
}

export function dispatchExecutionTargetCommand(
  db: DatabaseSync,
  command: Record<string, unknown>,
  ops: {
    readonly requireRuntime: () => void;
    readonly putExecutionTarget: (target: unknown) => unknown;
    readonly getExecutionTarget: (targetId: unknown) => unknown;
    readonly claimExecutionTarget: (
      jobId: unknown,
      now: unknown,
      targetId: unknown,
      afterOrdinal: unknown,
    ) => unknown;
    readonly updateExecutionTarget: (
      targetId: unknown,
      stage: unknown,
      disposition: unknown,
      nextEligibleAt: unknown,
    ) => unknown;
  },
): unknown {
  if (command.kind === "execution_put_target")
    return ops.putExecutionTarget(command.target);
  if (command.kind === "execution_targets_batch") {
    ops.requireRuntime();
    return runExecutionTargetsBatch(db, command.args);
  }
  if (command.kind === "execution_get_target")
    return ops.getExecutionTarget(command.targetId);
  if (command.kind === "execution_claim_target")
    return ops.claimExecutionTarget(
      command.jobId,
      command.now,
      command.targetId,
      command.afterOrdinal ?? -1,
    );
  if (command.kind === "execution_update_target")
    return ops.updateExecutionTarget(
      command.targetId,
      command.stage,
      command.disposition,
      command.nextEligibleAt,
    );
  fail();
}

export function selectionErrorReply(
  commandKind: string,
  error: unknown,
  sortLimitCode: string,
): { readonly code: string } | null {
  if (!(error instanceof Error) || !("code" in error)) return null;
  if (
    error.code === sortLimitCode &&
    (commandKind === "library_search_page" ||
      commandKind === "acquire_pdf_selection" ||
      commandKind === "parse_document_selection")
  )
    return { code: sortLimitCode };
  if (
    error.code === "execution-selector-too-large" &&
    (commandKind === "acquire_pdf_selection" ||
      commandKind === "parse_document_selection")
  )
    return { code: "execution-selector-too-large" };
  return null;
}

export function runExecutionTargetsBatch(
  db: DatabaseSync,
  raw: unknown,
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail();
  const cmd = raw as Record<string, unknown>;
  if (cmd.op === "put-page")
    return putExecutionTargetsPage(
      db,
      String(cmd.job_id ?? ""),
      cmd.targets as readonly ExecutionTargetRowInput[],
    );
  if (cmd.op === "finalize-frozen")
    return finalizeFrozenExecutionJob(
      db,
      cmd as unknown as FinalizeFrozenJobInput,
    );
  if (cmd.op === "abort-freezing")
    return abortFreezingExecutionJob(
      db,
      String(cmd.job_id ?? ""),
      typeof cmd.older_than === "string" ? cmd.older_than : undefined,
    );
  fail();
}
