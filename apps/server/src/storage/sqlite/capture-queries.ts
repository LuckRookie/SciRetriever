import type { DatabaseSync } from "node:sqlite";
import type {
  Identifier,
  ImportFileStatus,
  IntakePageFollowUpState,
  IntakePageResult as CaptureResult,
} from "@sciretriever/contracts";
import type { ExecutionJobStatus } from "./worker.js";

export interface StoredCaptureFollowUp {
  readonly acquire_pdf: IntakePageFollowUpState | null;
  readonly archive: IntakePageFollowUpState | null;
  readonly actor: string;
  readonly acquire_job_id: string | null;
  readonly archive_job_id: string | null;
}

export interface StoredCaptureAccepted {
  readonly matched_by: CaptureResult["matched_by"];
  readonly library_title: string | null;
  readonly has_new_identifier: boolean;
  readonly reused_job_id: string | null;
  readonly completion_state: "undecided" | "reused" | "scheduled";
}

export function hasNewIdentifiers(
  incoming: readonly Identifier[],
  existing: readonly Identifier[] | null,
): boolean {
  return (
    existing === null ||
    incoming.some(
      (item) =>
        !existing.some(
          (p) => p.namespace === item.namespace && p.value === item.value,
        ),
    )
  );
}

export function pendingPdfFile(
  itemId: string,
  literatureId: string,
  file: {
    readonly file_id: string;
    readonly file_name: string;
    readonly size_bytes: number | null;
    readonly sha256: string | null;
  },
  primarySha256: string | undefined,
): ImportFileStatus {
  const differs = Boolean(
    primarySha256 && file.sha256 !== null && file.sha256 !== primarySha256,
  );
  return {
    file_id: file.file_id,
    external_id: `${itemId}/pdf`,
    record_external_id: itemId,
    literature_id: literatureId,
    file_name: file.file_name,
    use: "primary-pdf",
    size_bytes: file.size_bytes,
    expected_sha256: file.sha256,
    action: primarySha256 && !differs ? "hash" : "upload",
    status: "pending",
    sha256: null,
    reason: differs ? "differs-from-primary" : null,
  };
}

export interface RecentCaptureCompletion {
  readonly job_id: string | null;
}

export interface CaptureJobState {
  readonly job_id: string;
  readonly status: string;
  readonly start_requested: boolean;
}

export function splitResultJson(raw: string | null): {
  result: Omit<CaptureResult, "file"> | null;
  follow_up: StoredCaptureFollowUp | null;
  metadata: CaptureResult["metadata"] | null;
  accepted: StoredCaptureAccepted | null;
} {
  if (raw === null)
    return { result: null, follow_up: null, metadata: null, accepted: null };
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const followUp = (parsed.follow_up_state ??
    null) as StoredCaptureFollowUp | null;
  const accepted = (parsed.accepted_state ??
    null) as StoredCaptureAccepted | null;
  const provisional = parsed.provisional === true;
  const metadata = (parsed.metadata ?? null) as
    | CaptureResult["metadata"]
    | null;
  if ("follow_up_state" in parsed) delete parsed.follow_up_state;
  if ("accepted_state" in parsed) delete parsed.accepted_state;
  if ("provisional" in parsed) delete parsed.provisional;
  return {
    result: provisional
      ? null
      : (parsed as unknown as Omit<CaptureResult, "file">),
    follow_up: followUp,
    metadata,
    accepted,
  };
}

export function serializeResultJson(
  result: Omit<CaptureResult, "file">,
  followUp?: StoredCaptureFollowUp | null,
  provisional = false,
  accepted?: StoredCaptureAccepted | null,
): string {
  return JSON.stringify({
    ...result,
    ...(followUp ? { follow_up_state: followUp } : {}),
    ...(provisional ? { provisional: true } : {}),
    ...(provisional && accepted ? { accepted_state: accepted } : {}),
  });
}

export function serializeProvisionalAccepted(
  itemId: string,
  batchId: string,
  literatureId: string,
  disposition: CaptureResult["disposition"],
  accepted: StoredCaptureAccepted,
  followUp?: StoredCaptureFollowUp | null,
): string {
  const metadata: CaptureResult["metadata"] =
    accepted.completion_state === "reused"
      ? { status: "completed", job_id: accepted.reused_job_id, code: null }
      : { status: "pending", job_id: null, code: null };
  return serializeResultJson(
    {
      item_id: itemId,
      batch_id: batchId,
      literature_id: literatureId,
      disposition,
      matched_by: accepted.matched_by,
      library_title: accepted.library_title,
      metadata,
      missing_folder_ids: [],
    },
    followUp,
    true,
    accepted,
  );
}

export function skipPendingFollowUp(
  followUp: StoredCaptureFollowUp | null,
): StoredCaptureFollowUp | null {
  if (!followUp) return null;
  return {
    ...followUp,
    acquire_pdf:
      followUp.acquire_pdf === "pending" ? "skipped" : followUp.acquire_pdf,
    archive: followUp.archive === "pending" ? "skipped" : followUp.archive,
  };
}

export function readPendingFollowUpKeys(
  db: DatabaseSync,
): { item_id: string; connection_id: string }[] {
  return db
    .prepare(
      `SELECT p.item_id, p.connection_id
       FROM intake_page_requests p JOIN intake_items i USING(item_id)
       WHERE p.result_json IS NOT NULL
         AND (json_extract(p.result_json,'$.follow_up_state.acquire_pdf')='pending'
           OR json_extract(p.result_json,'$.follow_up_state.archive')='pending')
       ORDER BY i.created_at ASC, i.rowid ASC`,
    )
    .all() as { item_id: string; connection_id: string }[];
}

function toJobState(
  row: Record<string, unknown> | undefined,
): CaptureJobState | null {
  if (!row) return null;
  return {
    job_id: String(row.job_id),
    status: String(row.status),
    start_requested: Boolean(row.start_requested),
  };
}

const ACTIVE_JOB = `j.status IN ('running','paused')
  OR (
    j.status='queued'
    AND (
      EXISTS(SELECT 1 FROM execution_events e
             WHERE e.job_id=j.job_id AND e.kind='task-start-requested')
      -- Another capture's own job, created but not yet started:
      -- its capture starts it (after a retry or a restart), so it
      -- counts as in progress and no second one is queued.
      OR j.idempotency_key LIKE 'web-capture-%'
    )
  )`;
const UNFINISHED_TARGET = `t.stage NOT IN ('completed','failed','skipped')
  AND (t.disposition IS NULL OR t.disposition NOT IN ('completed','failed','skipped'))`;

/** Work agreed to and not yet done on one paper, or on a snapshot of several. */
export interface UnfinishedWork {
  readonly job_id: string;
  readonly status: ExecutionJobStatus;
  /** Saved for an Agent's code, and then the service stopped. */
  readonly unstarted: 0 | 1;
  readonly literature_id: string | null;
  readonly snapshot_id: string | null;
  readonly processor: string | null;
  readonly spec_json: string | null;
  readonly language: string | null;
}
/** All of one kind; a job an Agent's code stands for counts before it is started. */
export function unfinishedWork(
  db: DatabaseSync,
  operation:
    | "acquire-pdf"
    | "parse-documents"
    | "build-archive"
    | "run-processor",
): UnfinishedWork[] {
  const job = `j.job_id,j.status,(j.idempotency_key LIKE 'agent-%' AND NOT EXISTS(SELECT 1 FROM execution_events e
      WHERE e.job_id=j.job_id AND e.kind='task-start-requested')) AS unstarted`,
    active = `(${ACTIVE_JOB} OR (j.status='queued' AND j.idempotency_key LIKE 'agent-%')) AND ${UNFINISHED_TARGET}`;
  return (operation === "acquire-pdf" || operation === "parse-documents"
    ? db
        .prepare(
          `SELECT ${job},t.literature_id,json_extract(j.selector_json,'$.translate.target_language') AS language FROM execution_jobs j JOIN execution_targets t USING(job_id)
             WHERE json_extract(j.selector_json,'$.goal')=? AND ${active}`,
        )
        .all(operation === "acquire-pdf" ? "pdf" : "parser")
    : db
        .prepare(
          `SELECT ${job},
               COALESCE(t.literature_id,json_extract(op.value,'$.request.inputs[0].literature_id')) AS literature_id,
               json_extract(op.value,'$.request.inputs[0].snapshot_id') AS snapshot_id,
               json_extract(op.value,'$.request.processor.id') AS processor,
               json_extract(op.value,'$.request.spec') AS spec_json,
               json_extract(op.value,'$.request.translate_only') AS language
             FROM execution_jobs j JOIN json_each(j.selector_json,'$.request.operations') op
             JOIN execution_targets t ON t.job_id=j.job_id AND t.ordinal=op.key
             WHERE op.type='object' AND json_extract(op.value,'$.operation')=? AND ${active}`,
        )
        .all(operation)) as unknown as UnfinishedWork[];
}

export function findActiveAcquireJob(
  db: DatabaseSync,
  literatureId: string,
): CaptureJobState | null {
  const row = db
    .prepare(
      `SELECT j.job_id, j.status,
              EXISTS(SELECT 1 FROM execution_events e
                     WHERE e.job_id=j.job_id AND e.kind='task-start-requested') AS start_requested
       FROM execution_jobs j
       JOIN execution_targets t USING(job_id)
       WHERE (
               ${ACTIVE_JOB}
             )
         AND json_extract(j.selector_json,'$.goal')='pdf'
         AND t.literature_id=?
         AND ${UNFINISHED_TARGET}
       ORDER BY j.created_at ASC, j.job_id ASC
       LIMIT 1`,
    )
    .get(literatureId) as Record<string, unknown> | undefined;
  return toJobState(row);
}

export function readJobByIdempotencyKey(
  db: DatabaseSync,
  idempotencyKey: string,
): CaptureJobState | null {
  const row = db
    .prepare(
      `SELECT j.job_id, j.status,
              EXISTS(SELECT 1 FROM execution_events e
                     WHERE e.job_id=j.job_id AND e.kind='task-start-requested') AS start_requested
       FROM execution_jobs j
       WHERE j.idempotency_key=?`,
    )
    .get(idempotencyKey) as Record<string, unknown> | undefined;
  return toJobState(row);
}

export function readJobState(
  db: DatabaseSync,
  jobId: string,
): CaptureJobState | null {
  const row = db
    .prepare(
      `SELECT j.job_id, j.status,
              EXISTS(SELECT 1 FROM execution_events e
                     WHERE e.job_id=j.job_id AND e.kind='task-start-requested') AS start_requested
       FROM execution_jobs j
       WHERE j.job_id=?`,
    )
    .get(jobId) as Record<string, unknown> | undefined;
  return toJobState(row);
}

export function hasActiveArchiveJob(
  db: DatabaseSync,
  literatureId: string,
  excludeJobId: string | null = null,
): boolean {
  const found = db
    .prepare(
      `SELECT 1 FROM execution_jobs j
       JOIN json_each(j.selector_json,'$.request.operations') op
       JOIN execution_targets t ON t.job_id=j.job_id AND t.ordinal=op.key
       WHERE (
               ${ACTIVE_JOB}
             )
         AND (? IS NULL OR j.job_id <> ?)
         AND op.type='object'
         AND json_extract(op.value,'$.operation')='build-archive'
         AND json_extract(op.value,'$.request.literature_id')=?
         AND t.literature_id=?
         AND ${UNFINISHED_TARGET}
       LIMIT 1`,
    )
    .get(excludeJobId, excludeJobId, literatureId, literatureId);
  return Boolean(found);
}

export function readRecentCompletion(
  db: DatabaseSync,
  r: {
    literature_id: string;
    exclude_item_id: string;
    since: string;
    now: string;
  },
): RecentCaptureCompletion | null {
  const sinceMs = Date.parse(r.since),
    nowMs = Date.parse(r.now);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(nowMs)) return null;
  const rows = db
    .prepare(
      `SELECT i.item_id, i.created_at,
              json_extract(p.result_json,'$.metadata.status') AS meta_status,
              json_extract(p.result_json,'$.metadata.job_id') AS job_id,
              json_extract(p.result_json,'$.metadata.code') AS meta_code,
              json_extract(p.result_json,'$.provisional') AS is_provisional,
              json_extract(p.result_json,'$.accepted_state.completion_state') AS completion_state,
              j.job_id AS verified_job_id, j.status AS job_status,
              j.idempotency_key AS job_key, j.finished_at AS job_finished_at
       FROM intake_items i JOIN intake_page_requests p USING(item_id)
       LEFT JOIN execution_jobs j ON j.job_id=json_extract(p.result_json,'$.metadata.job_id')
       WHERE i.origin='page' AND i.literature_id=? AND i.item_id!=? AND p.result_json IS NOT NULL
       ORDER BY i.created_at ASC, i.rowid ASC`,
    )
    .all(r.literature_id, r.exclude_item_id) as Record<
    string,
    string | number | null
  >[];
  type Attempt = {
    orderMs: number;
    expiryMs: number;
    seq: number;
    qualifies: boolean;
    job_id: string | null;
  };
  const attempts: Attempt[] = [],
    seenJobIds = new Set<string>();
  let seq = 0;
  for (const row of rows) {
    if (
      row.completion_state === "reused" ||
      (row.meta_status === "pending" &&
        Boolean(row.is_provisional) &&
        row.completion_state !== "scheduled")
    )
      continue;
    const jobId =
      typeof row.job_id === "string" && row.job_id.length > 0
        ? row.job_id
        : null;
    if (
      jobId &&
      row.meta_status === "completed" &&
      (seenJobIds.has(jobId) ||
        (row.job_key !== null && row.job_key !== `web-capture-${row.item_id}`))
    )
      continue;
    if (jobId) seenJobIds.add(jobId);
    const createdMs = Date.parse(String(row.created_at)),
      finishedMs = row.job_finished_at
        ? Date.parse(String(row.job_finished_at))
        : Number.NaN,
      expiryMs =
        Number.isFinite(finishedMs) && finishedMs <= nowMs
          ? finishedMs
          : createdMs;
    if (!Number.isFinite(createdMs)) continue;
    const qualifies =
      jobId !== null &&
      row.verified_job_id !== null &&
      row.job_status === "completed" &&
      (row.meta_status === "completed" || row.meta_status === "partial") &&
      row.meta_code !== "intake-needs-metadata";
    attempts.push({
      orderMs: createdMs,
      expiryMs,
      seq: seq++,
      qualifies,
      job_id: jobId,
    });
  }
  const directJobs = db
    .prepare(
      `SELECT job_id, status, created_at, coalesce(finished_at, created_at) AS done_at
       FROM execution_jobs
       WHERE idempotency_key NOT LIKE 'web-capture-%'
         AND status IN ('completed','failed','interrupted','cancelled','queued','running','paused')
         AND created_at <= ? AND coalesce(finished_at, created_at) BETWEEN ? AND ?
         AND EXISTS(SELECT 1 FROM json_each(selector_json,'$.request.operations') op
           WHERE op.type='object' AND json_extract(op.value,'$.operation')='acquire-metadata'
             AND json_extract(op.value,'$.request.kind')='lookup'
             AND EXISTS(SELECT 1 FROM json_each(op.value,'$.request.literature_ids') lid WHERE lid.value=?))
       ORDER BY created_at ASC`,
    )
    .all(r.now, r.since, r.now, r.literature_id) as Record<string, string>[];
  for (const job of directJobs) {
    const jobId = String(job.job_id),
      orderMs = Date.parse(String(job.created_at)),
      expiryMs = Date.parse(String(job.done_at));
    if (seenJobIds.has(jobId) || !Number.isFinite(orderMs)) continue;
    attempts.push({
      orderMs,
      expiryMs: Number.isFinite(expiryMs) ? expiryMs : orderMs,
      seq: seq++,
      qualifies: job.status === "completed",
      job_id: jobId,
    });
  }
  let latest: Attempt | null = null;
  for (const a of attempts) {
    if (a.orderMs > nowMs) continue;
    if (
      !latest ||
      a.orderMs > latest.orderMs ||
      (a.orderMs === latest.orderMs && a.seq > latest.seq)
    )
      latest = a;
  }
  return latest && latest.qualifies && latest.expiryMs >= sinceMs
    ? { job_id: latest.job_id }
    : null;
}
