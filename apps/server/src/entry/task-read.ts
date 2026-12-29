import {
  ContractValidationError,
  MAX_ACQUISITION_ATTEMPTS,
  parseAcquisitionAttempt,
  parseAcquisitionTaskTrace,
  parseIntakeTaskScope,
  parseTaskTranslation,
  type AcquisitionAttempt,
} from "@sciretriever/contracts";
import type { QueryApplication } from "../bootstrap/application.js";
import type { Logger } from "../logging/index.js";
import type { ExecutionRepository } from "../storage/execution/repository.js";
import type {
  ExecutionEvent,
  ExecutionJobListItem,
  ExecutionJobStatus,
  ExecutionTarget,
} from "../storage/sqlite/worker.js";
import {
  inspectJobPauseInfo,
  readProcessingTaskWithEvents,
} from "../application/jobs/processing.js";
import type { TranslationProgress } from "../translation/progress.js";
import { sourceStatistics } from "../application/source-statistics.js";
import {
  operationRecord as inputRecord,
  ProductOperationError,
} from "./query-operations.js";
import { presentAcquisitionAttempt } from "../providers/shared/source-problem.js";

type ReviewRead = NonNullable<QueryApplication["reviewRead"]>;
export async function readAgentSessions(review: ReviewRead, value: unknown) {
  const r = inputRecord(value, ["operation", "request"]);
  if (r.operation === "list") {
    inputRecord(
      r.request,
      [],
      ["job_id", "literature_id", "status", "before", "limit"],
    );
    return review("session-list", r.request);
  }
  if (r.operation === "read") {
    inputRecord(r.request, ["session_id"], ["after", "limit"]);
    return review("session-read", r.request);
  }
  if (r.operation === "revision") {
    inputRecord(r.request, []);
    return review("session-revision", {});
  }
  throw new ContractValidationError();
}
interface TaskReadOptions {
  readonly event_cursor?: number | null | undefined;
  readonly event_limit?: number | undefined;
  readonly target_cursor?: number | null | undefined;
  readonly target_limit?: number | undefined;
}
function taskScope(selector: unknown) {
  return selector && typeof selector === "object" && "scope" in selector
    ? parseIntakeTaskScope(selector.scope)
    : null;
}
function buildAcquisitionTraces(
  events: readonly Pick<ExecutionEvent, "payload">[],
) {
  const traces = new Map<
    string,
    {
      target_id: string;
      attempt_id: string;
      literature_id: string;
      attempts: AcquisitionAttempt[];
      truncated: boolean;
    }
  >();
  for (const event of events) {
    const payload = inputRecord(event.payload, [
      "target_id",
      "attempt_id",
      "literature_id",
      "attempt",
    ]);
    const parsed = parseAcquisitionTaskTrace({
      target_id: payload.target_id,
      attempt_id: payload.attempt_id,
      literature_id: payload.literature_id,
      attempts: [payload.attempt],
      truncated: false,
    });
    const key = parsed.attempt_id + ":" + parsed.literature_id;
    let row = traces.get(key);
    if (!row) {
      row = { ...parsed, attempts: [] };
      traces.set(key, row);
    }
    if (row.attempts.length >= MAX_ACQUISITION_ATTEMPTS) row.truncated = true;
    else
      row.attempts.push(
        presentAcquisitionAttempt(parseAcquisitionAttempt(payload.attempt)),
      );
  }
  return [...traces.values()].map(parseAcquisitionTaskTrace);
}
function optInt(
  value: unknown,
  min: number,
  max: number,
  nullable: boolean,
  path: string,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null && nullable) return null;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new ContractValidationError(
      [path],
      [{ path, reason: "invalid value" }],
    );
  return value;
}
async function readPagedTargets(
  repository: ExecutionRepository,
  jobId: string,
  options: TaskReadOptions,
) {
  const limit = options.target_limit ?? 100;
  const afterOrdinal =
    options.target_cursor !== undefined && options.target_cursor !== null
      ? options.target_cursor - 1
      : -1;
  const targets = await repository.listTargetsPage(jobId, {
    afterOrdinal,
    limit,
    visibleOnly: true,
  });
  const last = targets.at(-1);
  const more =
    targets.length === limit &&
    last !== undefined &&
    (
      await repository.listTargetsPage(jobId, {
        afterOrdinal: last.ordinal,
        limit: 1,
        visibleOnly: true,
      })
    ).length > 0;
  return {
    targets,
    targets_truncated: more,
    next_target_cursor: more && last ? last.ordinal + 1 : null,
  };
}
async function readPagedEvents(
  repository: ExecutionRepository,
  jobId: string,
  options: TaskReadOptions,
) {
  const hasCursor =
    options.event_cursor !== undefined && options.event_cursor !== null;
  const limit = options.event_limit ?? (hasCursor ? 50 : 0);
  const after = hasCursor ? options.event_cursor! - 1 : -1;
  if (limit === 0) {
    const probe = await repository.listEvents(jobId, after, 1, "oldest");
    return {
      events: [] as readonly ExecutionEvent[],
      events_truncated: probe.length > 0,
      next_event_cursor: probe[0]?.sequence ?? null,
    };
  }
  const page = await repository.listEvents(jobId, after, limit + 1, "oldest");
  const more = page.length > limit;
  return {
    events: more ? page.slice(0, limit) : page,
    events_truncated: more,
    next_event_cursor: more ? page[limit]!.sequence : null,
  };
}
async function readTaskDetail(
  repository: ExecutionRepository,
  id: string,
  options?: TaskReadOptions,
) {
  if (!options) {
    const [
      { task, acquisition, technical, citation_cooldowns },
      policy,
      budget,
    ] = await Promise.all([
      readProcessingTaskWithEvents(repository, id, true),
      repository.getPolicy(id),
      repository.getBudget(id),
    ]);
    return {
      ...task,
      scope: taskScope(task.job.selector),
      acquisition_traces: buildAcquisitionTraces(acquisition.events),
      acquisition_traces_truncated: acquisition.truncated,
      events: technical,
      events_truncated: (technical[0]?.sequence ?? 0) > 0,
      ...(citation_cooldowns.sources.length
        ? { citation_source_cooldowns: citation_cooldowns.sources }
        : {}),
      ...(citation_cooldowns.truncated
        ? { citation_source_cooldowns_truncated: true as const }
        : {}),
      policy,
      budget,
    };
  }
  const [targetPage, eventPage, policy, budget] = await Promise.all([
    readPagedTargets(repository, id, options),
    readPagedEvents(repository, id, options),
    repository.getPolicy(id),
    repository.getBudget(id),
  ]);
  const { task, acquisition, citation_cooldowns } =
    await readProcessingTaskWithEvents(
      repository,
      id,
      true,
      targetPage.targets,
    );
  return {
    ...task,
    scope: taskScope(task.job.selector),
    acquisition_traces: buildAcquisitionTraces(acquisition.events),
    acquisition_traces_truncated: acquisition.truncated,
    events: eventPage.events,
    events_truncated: eventPage.events_truncated,
    next_event_cursor: eventPage.next_event_cursor,
    targets_truncated: targetPage.targets_truncated,
    next_target_cursor: targetPage.next_target_cursor,
    ...(citation_cooldowns.sources.length
      ? { citation_source_cooldowns: citation_cooldowns.sources }
      : {}),
    ...(citation_cooldowns.truncated
      ? { citation_source_cooldowns_truncated: true as const }
      : {}),
    policy,
    budget,
  };
}
export async function readTaskQuery(q: QueryApplication, value: unknown) {
  const r = inputRecord(
    value,
    ["job_id"],
    ["event_cursor", "event_limit", "target_cursor", "target_limit"],
  );
  if (
    typeof r.job_id !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(r.job_id)
  )
    throw new ContractValidationError(
      ["job_id"],
      [{ path: "job_id", reason: "invalid value" }],
    );
  const options: TaskReadOptions = {
    event_cursor: optInt(
      r.event_cursor,
      0,
      Number.MAX_SAFE_INTEGER,
      true,
      "event_cursor",
    ),
    event_limit: optInt(r.event_limit, 0, 500, false, "event_limit") as
      | number
      | undefined,
    target_cursor: optInt(
      r.target_cursor,
      0,
      Number.MAX_SAFE_INTEGER,
      true,
      "target_cursor",
    ),
    target_limit: optInt(r.target_limit, 1, 1000, false, "target_limit") as
      | number
      | undefined,
  };
  if (q.tasks) return q.tasks.read(r.job_id, options);
  if (q.taskRead) return q.taskRead(r.job_id);
  throw new ProductOperationError("query-unavailable");
}
export async function readCliTaskInspect(q: QueryApplication, value: unknown) {
  const r = inputRecord(
    value,
    ["job_id"],
    ["event_cursor", "event_limit", "target_cursor", "target_limit"],
  );
  if (
    r.event_cursor !== undefined ||
    r.event_limit !== undefined ||
    r.target_cursor !== undefined ||
    r.target_limit !== undefined
  )
    return readTaskQuery(q, value);
  if (
    typeof r.job_id !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(r.job_id)
  )
    throw new ContractValidationError(
      ["job_id"],
      [{ path: "job_id", reason: "invalid value" }],
    );
  if (q.tasks) return q.tasks.read(r.job_id);
  if (q.taskRead) return q.taskRead(r.job_id);
  throw new ProductOperationError("query-unavailable");
}
/** Targets of a task that parses and translates, with how far each is (spec 9.11). */
function translatingTargets(
  selector: unknown,
  targets: readonly ExecutionTarget[],
  progress?: TranslationProgress,
) {
  const language = parseTaskTranslation(selector);
  return targets.map((target) => {
    // The catalog has no stage for it: its second lane is stored as `analysis`.
    if (!language || target.stage !== "analysis") return target;
    const translation =
      target.literature_id && progress?.ofPaper(target.literature_id, language);
    return {
      ...target,
      stage: "translating" as const,
      ...(translation ? { translation } : {}),
    };
  });
}
type CursorOrder = "newest" | "finished";
interface TaskCursor {
  readonly timestamp: string;
  readonly job_id: string;
  readonly order: CursorOrder;
}
export const writeCursor = (cursor: TaskCursor): string =>
  Buffer.from(JSON.stringify(cursor)).toString("base64url");
export function readCursor(cursor: string, order: CursorOrder) {
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(cursor))
    throw new ContractValidationError();
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new ContractValidationError();
  }
  const r = inputRecord(decoded, ["timestamp", "job_id", "order"]);
  if (
    r.order !== order ||
    typeof r.timestamp !== "string" ||
    !r.timestamp ||
    r.timestamp.length > 64 ||
    typeof r.job_id !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(r.job_id)
  )
    throw new ContractValidationError();
  return { timestamp: r.timestamp, job_id: r.job_id };
}
/** A task of a list with its scope, and why it is paused if it is. */
export async function presentListedTask<T extends ExecutionJobListItem>(
  repository: ExecutionRepository,
  task: T,
  logger?: Logger,
) {
  let pauseInfo = null;
  if (task.status === "paused") {
    try {
      pauseInfo = await inspectJobPauseInfo(repository, task.job_id);
    } catch (error) {
      logger?.warn("task-pause-info-unavailable", {
        job_id: task.job_id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    ...task,
    scope: taskScope(task.selector),
    ...(pauseInfo
      ? {
          pause_reason: pauseInfo.reason,
          ...(pauseInfo.category ? { pause_category: pauseInfo.category } : {}),
        }
      : {}),
  };
}
/** Read-only task projections; no recovery or runtime lock is started. */
export function createTaskReader(
  repository: ExecutionRepository,
  defaultWriter?: ExecutionRepository,
  logger?: Logger,
  translating?: TranslationProgress,
) {
  const read = async (
    id: string,
    options?: {
      readonly event_cursor?: number | null | undefined;
      readonly event_limit?: number | undefined;
      readonly target_cursor?: number | null | undefined;
      readonly target_limit?: number | undefined;
    },
  ) => {
    const task = await readTaskDetail(repository, id, options);
    return {
      ...task,
      targets: translatingTargets(task.job.selector, task.targets, translating),
    };
  };
  return {
    /** What the page's own reads (task-page.ts) go through. */
    repository,
    sourceStatistics: (
      value: unknown,
      signal?: AbortSignal,
      writer?: ExecutionRepository,
    ) =>
      sourceStatistics(
        repository,
        value,
        signal,
        undefined,
        writer ?? defaultWriter,
        logger,
      ),
    list: async (
      limit = 100,
      cursor?: string,
      statusGroup?: "active" | "attention" | "ended",
    ) => {
      const groups: Readonly<
        Record<"active" | "attention" | "ended", readonly ExecutionJobStatus[]>
      > = {
        active: ["queued", "running"],
        attention: ["paused", "interrupted", "failed"],
        ended: ["completed", "cancelled", "failed"],
      };
      const statuses = statusGroup === undefined ? [] : groups[statusGroup];
      const order = statusGroup === "ended" ? "finished" : "newest";
      const before = cursor === undefined ? null : readCursor(cursor, order);
      const tasks = await repository.listJobs(limit, order, before, statuses);
      const last = tasks.at(-1);
      const next = last
        ? {
            timestamp:
              order === "finished"
                ? (last.finished_at ?? last.created_at)
                : last.created_at,
            job_id: last.job_id,
          }
        : null;
      const hasNext =
        tasks.length === limit &&
        next !== null &&
        (await repository.listJobs(1, order, next, statuses)).length > 0;
      const items = await Promise.all(
        tasks.map((task) => presentListedTask(repository, task, logger)),
      );
      return {
        tasks: items,
        next_cursor: hasNext ? writeCursor({ ...next, order }) : null,
      };
    },
    read,
  };
}
