import {
  ContractValidationError,
  parseTaskAttention,
  parseTaskAttentionIgnore,
  parseTaskDiscoverySources,
  TASK_KINDS,
  type TaskAttention,
  type TaskKind,
  type TaskPaperPage,
  type TaskPaperProcess,
} from "@sciretriever/contracts";
import { presentBrowserSteps } from "../application/browser-steps.js";
import { recordOperation } from "../application/operations.js";
import { ProcessingTaskError } from "../application/jobs/processing.js";
import type { Logger } from "../logging/index.js";
import type { ExecutionRepository } from "../storage/execution/repository.js";
import type {
  ExecutionJobStatus,
  SqliteWorker,
} from "../storage/sqlite/worker.js";
import { presentListedTask, readCursor, writeCursor } from "./task-read.js";

const STATUSES = [
  "queued",
  "running",
  "paused",
  "interrupted",
  "completed",
  "cancelled",
  "failed",
] as const satisfies readonly ExecutionJobStatus[];
/** The page's two sections: every task and batch is in exactly one of them. */
const GROUPS: Readonly<
  Record<
    string,
    {
      readonly statuses: readonly ExecutionJobStatus[];
      readonly batches: "current" | "past";
      readonly order: "created" | "finished";
    }
  >
> = {
  current: {
    statuses: ["queued", "running", "paused"],
    batches: "current",
    order: "created",
  },
  past: {
    statuses: ["completed", "cancelled", "failed", "interrupted"],
    batches: "past",
    order: "finished",
  },
};
const PAPER_CURSOR = /^([0-3])\.(\d{1,15})$/u;

const invalid = (): never => {
  throw new ContractValidationError();
};
function number(value: string | null, fallback: number, maximum: number) {
  const n = Number(value ?? fallback);
  return Number.isSafeInteger(n) && n >= 1 && n <= maximum ? n : invalid();
}
function flag(value: string | null): boolean {
  return value === null || value === "0"
    ? false
    : value === "1"
      ? true
      : invalid();
}
function words(value: string | null, maximum: number): string | null {
  const text = value?.trim();
  if (!text) return null;
  return text.length <= maximum && !text.includes("\0") ? text : invalid();
}
function several<T extends string>(
  value: string | null,
  allowed: readonly T[],
): readonly T[] | null {
  if (value === null) return null;
  const given = value.split(",");
  return given.every((item): item is T => allowed.includes(item as T))
    ? given
    : invalid();
}

const CURSOR_ORDER = { created: "newest", finished: "finished" } as const;
function listRequest(query: URLSearchParams, now: string) {
  const named = query.get("status_group");
  if (named !== null && !Object.hasOwn(GROUPS, named)) invalid();
  const group = named === null ? null : GROUPS[named]!;
  const order = group?.order ?? "created";
  const status = several(query.get("status"), STATUSES);
  const statuses = status
    ? status.filter((item) => !group || group.statuses.includes(item))
    : (group?.statuses ?? []);
  if (status && !statuses.length) return null;
  const cursor = query.get("cursor"),
    after = cursor === null ? null : readCursor(cursor, CURSOR_ORDER[order]);
  return {
    op: "list" as const,
    limit: number(query.get("limit"), 100, 1000),
    order,
    after: after && { at: after.timestamp, id: after.job_id },
    statuses,
    batches: group?.batches ?? ("all" as const),
    kinds: several<TaskKind>(query.get("kind"), TASK_KINDS),
    initiator: words(query.get("initiator"), 200),
    text: words(query.get("q"), 200),
    named_kinds: several<TaskKind>(query.get("name_kind"), TASK_KINDS) ?? [],
    now,
  };
}

/** The reads of the task list and the task page over HTTP (technical 02, 10.4). */
export function createTaskPage(
  repository: ExecutionRepository,
  options: {
    /** Where a person's “忽略” is recorded. */
    readonly records: SqliteWorker;
    /** The parsing service answers now; null while that is not known. */
    readonly parserReachable: (signal?: AbortSignal) => Promise<boolean | null>;
    readonly logger?: Logger | undefined;
  },
) {
  const now = () => new Date().toISOString();
  return {
    async list(query: URLSearchParams) {
      const request = listRequest(query, now());
      // A status outside the group: nothing is in both.
      if (!request) return { tasks: [], batches: [], next_cursor: null };
      const page = await repository.taskPage(request);
      return {
        tasks: await Promise.all(
          page.tasks.map((task) =>
            presentListedTask(repository, task, options.logger),
          ),
        ),
        batches: page.batches,
        // The filter's choices do not change from page to page.
        ...(request.after
          ? {}
          : { initiators: await repository.taskPage({ op: "initiators" }) }),
        next_cursor:
          page.after &&
          writeCursor({
            timestamp: page.after.at,
            job_id: page.after.id,
            order: CURSOR_ORDER[request.order],
          }),
      };
    },

    /** What the page says of one task beside its detail. */
    async head(jobId: string, detail: unknown) {
      const [summary] = await repository.taskPage({
        op: "summaries",
        job_ids: [jobId],
      });
      return {
        ...(summary ? { summary } : {}),
        discovery_sources: discoverySources(detail),
      };
    },

    async attention(signal?: AbortSignal): Promise<TaskAttention> {
      const facts = await repository.taskPage({ op: "attention", now: now() });
      // Asked only while a task waits for it. Once it answers they go on.
      const down =
        facts.parser.tasks > 0 &&
        (await options.parserReachable(signal)) !== true;
      const items = [
        ...(down
          ? [
              {
                kind: "service" as const,
                service: "parser" as const,
                ...facts.parser,
              },
            ]
          : []),
        ...facts.items,
      ];
      return parseTaskAttention({
        count: items.length,
        items,
        incomplete: { count: facts.incomplete },
        truncated: facts.truncated,
      });
    },

    async ignore(value: unknown) {
      const { job_ids = [], batch_ids = [] } = parseTaskAttentionIgnore(value);
      if (!(await repository.taskPage({ op: "known", job_ids, batch_ids })))
        throw new ProcessingTaskError("processing-not-found");
      for (const scope of [
        ...job_ids.map((job_id) => ({ job_id })),
        ...batch_ids.map((batch_id) => ({ batch_id })),
      ])
        await recordOperation(
          options.records,
          "task-ignore",
          scope,
          async () => ({}),
        );
      return { ignored: job_ids.length + batch_ids.length };
    },

    async papers(
      jobId: string,
      query: URLSearchParams,
    ): Promise<TaskPaperPage> {
      const cursor = query.get("cursor");
      const at = cursor === null ? null : PAPER_CURSOR.exec(cursor);
      if (cursor !== null && !at) invalid();
      const page = await repository.taskPage({
        op: "papers",
        job_id: jobId,
        limit: number(query.get("limit"), 50, 200),
        after: at && { rank: Number(at[1]), ordinal: Number(at[2]) },
        unsuccessful: flag(query.get("unsuccessful")),
        via: words(query.get("via"), 96),
        now: now(),
      });
      if (!page) throw new ProcessingTaskError("processing-not-found");
      const { after, ...rest } = page;
      return {
        ...rest,
        next_cursor: after && `${after.rank}.${after.ordinal}`,
      };
    },

    async paper(jobId: string, targetId: string): Promise<TaskPaperProcess> {
      const paper = await repository.taskPage({
        op: "paper",
        job_id: jobId,
        target_id: targetId,
        now: now(),
      });
      if (!paper) throw new ProcessingTaskError("processing-not-found");
      return {
        ...paper,
        browser: {
          ...paper.browser,
          steps: presentBrowserSteps(paper.browser.steps),
        },
      };
    },
  };
}
export type TaskPageReads = ReturnType<typeof createTaskPage>;

/** Each source of a discovery: what it found, and why that is not all it has. */
function discoverySources(detail: unknown) {
  const { source_results, results } = detail as {
    readonly source_results?: {
      readonly metadata?: {
        readonly sources: readonly {
          readonly source: string;
          readonly included: number;
          readonly new_literatures?: number;
        }[];
      } | null;
    };
    readonly results?: readonly {
      readonly result?: { readonly source_results?: unknown };
    }[];
  };
  const last = results?.at(-1)?.result?.source_results;
  const outcomes = new Map(
    (Array.isArray(last)
      ? (last as {
          readonly provider_name: string;
          readonly outcome: string;
          readonly problem: {
            readonly technical_details: {
              readonly diagnostics: readonly { readonly code: string }[];
            };
          } | null;
        }[])
      : []
    ).map((source) => [source.provider_name, source]),
  );
  const counted = source_results?.metadata?.sources ?? [];
  const names = new Set([
    ...counted.map(({ source }) => source),
    ...outcomes.keys(),
  ]);
  return parseTaskDiscoverySources(
    [...names].map((source) => {
      const counts = counted.find((item) => item.source === source),
        end = outcomes.get(source);
      return {
        source,
        found: counts?.included ?? 0,
        new: counts ? (counts.new_literatures ?? null) : 0,
        incomplete:
          !end || end.outcome === "EXHAUSTED"
            ? null
            : {
                reason:
                  end.outcome === "SCAN_LIMIT_REACHED"
                    ? "scan-limit"
                    : end.outcome === "FAILED"
                      ? "failed"
                      : "interrupted",
                code:
                  end.problem?.technical_details.diagnostics[0]?.code ?? null,
              },
      };
    }),
  );
}
