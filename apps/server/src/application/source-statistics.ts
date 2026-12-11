import {
  parseSourceStatisticsRequest,
  type SourceStatistics,
  type SourceStatisticsRequest,
} from "@sciretriever/contracts";
import type { Logger } from "../logging/index.js";
import { LITERATURE_PROVIDERS } from "../providers/registry.js";
import {
  combineJobSourceStatistics,
  type JobSourceStatisticsSummary,
} from "../storage/execution/job-source-statistics.js";
import type { ExecutionRepository } from "../storage/execution/repository.js";
import type { JobSourceStatisticsRowInput } from "../storage/sqlite/review-engine.js";
import { SourceResultAggregation } from "./source-results.js";

const BACKFILL_BATCH_SIZE = 16;
const RECORDED_SINCE_BATCH_SIZE = 4;

interface RecordedSinceCandidate {
  readonly job_id: string;
  readonly job_created_at: string;
}

function earlierRecordedSince(
  current: RecordedSinceCandidate | null,
  candidate: RecordedSinceCandidate,
): RecordedSinceCandidate {
  if (!current) return candidate;
  const currentTime = Date.parse(current.job_created_at);
  const candidateTime = Date.parse(candidate.job_created_at);
  if (candidateTime !== currentTime)
    return candidateTime < currentTime ? candidate : current;
  return candidate.job_id < current.job_id ? candidate : current;
}

async function readRecords(
  repository: ExecutionRepository,
  request: SourceStatisticsRequest,
  through: string,
  signal?: AbortSignal,
) {
  const totals = new SourceResultAggregation(),
    from =
      request.range === "all"
        ? null
        : new Date(Date.parse(through) - 30 * 86400000).toISOString();
  let after = 0,
    snapshot: number | null = null,
    recordedSince: string | null = null;
  for (;;) {
    signal?.throwIfAborted();
    const page = await repository.sourceRecordPage({
      job_id: null,
      from,
      through,
      after,
      snapshot,
      limit: 1000,
    });
    if (snapshot !== null && snapshot !== page.snapshot)
      throw new Error("source-record-snapshot-changed");
    snapshot = page.snapshot;
    recordedSince = page.recorded_since;
    for (const event of page.events) totals.accept(event);
    if (page.next_after === null) return { totals, recordedSince };
    if (!Number.isSafeInteger(page.next_after) || page.next_after <= after)
      throw new Error("source-record-cursor-invalid");
    after = page.next_after;
  }
}

/** Legacy full-event replay kept for equivalence verification against `job_source_statistics`. */
export async function sourceStatisticsReplay(
  repository: ExecutionRepository,
  value: unknown,
  signal?: AbortSignal,
  clock: () => Date = () => new Date(),
): Promise<SourceStatistics> {
  const request = parseSourceStatisticsRequest(value),
    through = clock().toISOString(),
    { totals, recordedSince } = await readRecords(
      repository,
      request,
      through,
      signal,
    );
  return totals.statistics(request, through, recordedSince);
}

function errorCode(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.length > 0
  )
    return error.code;
  if (error instanceof Error && error.name) return error.name;
  return "persist-failed";
}

export async function sourceStatistics(
  repository: ExecutionRepository,
  value: unknown,
  signal?: AbortSignal,
  clock: () => Date = () => new Date(),
  writer?: ExecutionRepository,
  logger?: Logger,
): Promise<SourceStatistics> {
  const request = parseSourceStatisticsRequest(value);
  const through = clock().toISOString();
  const from =
    request.range === "all"
      ? null
      : new Date(Date.parse(through) - 30 * 86400000).toISOString();

  signal?.throwIfAborted();
  const snapshot = await repository.sourceStatisticsSnapshot({ from, through });
  const persistTarget = writer ?? repository;
  const canPersist = snapshot.has_table && persistTarget.canWriteReview;
  if (
    writer &&
    snapshot.has_table &&
    !writer.canWriteReview &&
    (snapshot.to_finalize.length > 0 ||
      snapshot.in_range_stale.length > 0 ||
      snapshot.recorded_since_stale.length > 0)
  ) {
    const fields = {
      operation: "source-statistics",
      code: "writer-not-writable",
    };
    if (logger) logger.warn("source-statistics-persist-unavailable", fields);
    else
      process.stderr.write(
        "WARN component=source-statistics source-statistics-persist-unavailable operation=source-statistics code=writer-not-writable\n",
      );
  }

  const summaries: JobSourceStatisticsSummary[] = snapshot.in_range_cached.map(
    (item) => item.summary,
  );
  let recordedSince: RecordedSinceCandidate | null =
    snapshot.recorded_since_cached;

  const persistBatch = async (rows: readonly JobSourceStatisticsRowInput[]) => {
    if (!canPersist || !rows.length) return;
    try {
      await persistTarget.putJobSourceStatistics(rows);
    } catch (error) {
      if (signal?.aborted) throw error;
      const code = errorCode(error);
      if (logger)
        logger.warn("source-statistics-persist-failed", {
          operation: "source-statistics",
          code,
        });
      else
        process.stderr.write(
          `WARN component=source-statistics source-statistics-persist-failed operation=source-statistics code=${code}\n`,
        );
    }
  };

  for (
    let offset = 0;
    offset < snapshot.to_finalize.length;
    offset += BACKFILL_BATCH_SIZE
  ) {
    signal?.throwIfAborted();
    await persistBatch(
      snapshot.to_finalize.slice(offset, offset + BACKFILL_BATCH_SIZE),
    );
  }

  for (let offset = 0; offset < snapshot.in_range_stale.length; ) {
    signal?.throwIfAborted();
    const jobIds = snapshot.in_range_stale
      .slice(offset, offset + BACKFILL_BATCH_SIZE)
      .map((item) => item.job_id);
    const computed = await repository.computeJobSourceStatistics({
      snapshot: snapshot.snapshot,
      through,
      job_ids: jobIds,
    });
    const toPersist: JobSourceStatisticsRowInput[] = [];
    for (const entry of computed.entries) {
      if (entry.has_source_events) {
        summaries.push(entry.summary);
        recordedSince = earlierRecordedSince(recordedSince, {
          job_id: entry.job_id,
          job_created_at: entry.job_created_at,
        });
      }
      if (entry.persist) toPersist.push(entry.persist);
    }
    await persistBatch(toPersist);
    offset += Math.max(1, computed.processed_count);
  }

  for (let offset = 0; offset < snapshot.recorded_since_stale.length; ) {
    signal?.throwIfAborted();
    const jobIds = snapshot.recorded_since_stale
      .slice(offset, offset + RECORDED_SINCE_BATCH_SIZE)
      .map((item) => item.job_id);
    const computed = await repository.computeJobSourceStatistics({
      snapshot: snapshot.snapshot,
      through,
      job_ids: jobIds,
    });
    const toPersist: JobSourceStatisticsRowInput[] = [];
    let foundEarlier = false;
    for (const entry of computed.entries) {
      if (entry.persist) toPersist.push(entry.persist);
      if (entry.has_source_events) {
        recordedSince = earlierRecordedSince(recordedSince, {
          job_id: entry.job_id,
          job_created_at: entry.job_created_at,
        });
        foundEarlier = true;
      }
    }
    await persistBatch(toPersist);
    if (foundEarlier) break;
    offset += Math.max(1, computed.processed_count);
  }

  return combineJobSourceStatistics(
    summaries,
    request,
    through,
    recordedSince?.job_created_at ?? null,
    (source) => LITERATURE_PROVIDERS[source]?.metadata ?? [],
  );
}
