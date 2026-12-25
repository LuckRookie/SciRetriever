import { ParserUnreachableError } from "../../parsing/reachability.js";
import type { ExecutionRepository } from "../../storage/execution/repository.js";
import type {
  ExecutionEvent,
  ExecutionJobCursor,
} from "../../storage/sqlite/worker.js";
import {
  isQuotaCategory,
  isQuotaExhaustedError,
  type QuotaCategory,
} from "../portal-gate.js";
import { QueuePausedError } from "./service.js";

/** Pauses that end by themselves: nothing failed, the task waits for something. */
export const WAITING_PAUSES: ReadonlySet<unknown> = new Set([
  "quota-exhausted",
  "parser-unavailable",
]);

/** The pause an error means for a whole task, or null when it is one target's own. */
export function pauseFor(error: unknown): QueuePausedError | null {
  if (error instanceof QueuePausedError) return error;
  if (error instanceof ParserUnreachableError)
    return new QueuePausedError({
      code: "parser-unavailable",
      reason: "The parse service cannot be reached.",
      action:
        "The task resumes by itself once the parse service answers; it is asked every minute.",
      retryable: true,
    });
  if (isQuotaExhaustedError(error))
    return new QueuePausedError(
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
  return null;
}

interface JobPauseInfo {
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

/** Paused tasks one page at a time, newest first, each once. */
export async function* pausedJobs(
  repository: ExecutionRepository,
): AsyncGenerator<string> {
  let before: ExecutionJobCursor | null = null;
  const seen = new Set<string>();
  for (;;) {
    const jobs = await repository.listJobs(1000, "newest", before, ["paused"]);
    for (const { job_id } of jobs) {
      if (seen.has(job_id)) continue;
      seen.add(job_id);
      yield job_id;
    }
    if (jobs.length < 1000) return;
    const last = jobs.at(-1)!,
      next: ExecutionJobCursor = {
        timestamp: last.created_at,
        job_id: last.job_id,
      };
    if (before?.timestamp === next.timestamp && before.job_id === next.job_id)
      return;
    before = next;
  }
}

/**
 * Tasks paused because the parse service was down go on once it answers. It
 * is asked every minute, and only while such a task exists: after a run ends
 * and after a start `look` finds out whether there is one.
 */
export class ParserRecovery {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  constructor(
    private readonly options: {
      readonly repository: ExecutionRepository;
      readonly reachable: () => Promise<boolean>;
      readonly resume: (jobId: string) => Promise<void>;
      readonly interval_ms: number;
    },
  ) {}
  /** Watch, when a task waits for the parse service. */
  look(): void {
    void this.waiting().then(
      (jobs) => jobs.length && this.watch(),
      () => this.watch(),
    );
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
  private watch(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check()
        .catch(() => undefined)
        .finally(() => this.look());
    }, this.options.interval_ms);
    this.timer.unref();
  }
  private async check(): Promise<void> {
    const jobs = await this.waiting();
    if (!jobs.length || !(await this.options.reachable())) return;
    for (const job of jobs)
      if (!this.stopped) await this.options.resume(job).catch(() => undefined);
  }
  private async waiting(): Promise<readonly string[]> {
    const jobs: string[] = [];
    if (this.stopped) return jobs;
    for await (const job of pausedJobs(this.options.repository)) {
      const info = await inspectJobPauseInfo(
        this.options.repository,
        job,
      ).catch(() => null);
      if (info?.reason === "parser-unavailable") jobs.push(job);
    }
    return jobs;
  }
}
