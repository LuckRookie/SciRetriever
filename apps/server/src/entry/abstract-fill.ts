import {
  ABSTRACT_FILL_START,
  ABSTRACT_SOURCES,
  parseAbstractFillRequest,
  type AbstractFillOperationRequest,
  type AbstractFillPlan,
  type AbstractFillProgress,
  type AbstractFillScope,
  type AbstractSource,
  type LiteratureId,
  type MetadataObservation,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type { ProcessingTaskService } from "../application/jobs/processing.js";
import {
  QueueInterruptedError,
  QueuePausedError,
  QueueTargetFailureError,
} from "../application/jobs/service.js";
import { addAbstract } from "../literature/abstracts.js";
import type { MetadataRegistry } from "../metadata/registry.js";
import {
  ANSWER_CUT,
  MetadataProviderFailure,
  type AbstractPort,
} from "../metadata/ports.js";
import type { ExecutionRepository } from "../storage/execution/repository.js";
import type {
  AbstractFillRead,
  AbstractPaper,
  AbstractRun,
} from "../storage/sqlite/abstract-fill-engine.js";
import type {
  ExecutionJobStatus,
  SqliteWorker,
} from "../storage/sqlite/worker.js";
import { citationClock, type CitationClock } from "./citation-cooldown.js";
import { writeMetadataItems } from "./metadata-write.js";
import { ProductOperationError } from "./query-operations.js";

/** Papers gone through between two saved places: some 20 requests. */
const PAGE = 2_000;
/**
 * Written before giving way: some 100 ms, within what any writer may hold.
 * The index follows every write, and would let through one paper at a time.
 */
const AT_ONCE = 16;
/** What passes by itself is waited for; what takes longer is left to a person. */
const WAIT_MINUTES = [1, 5, 15];
const LONGEST_WAIT_MS = 15 * 60_000;

const ALL_REFUSED = {
  code: "metadata-provider-http",
  reason: "The source refused a request, whatever numbers were in it.",
  action: "Look at how the source is asked now, then retry.",
  retryable: true,
};
/** One number, or the size of the answer, is in the way: fewer are asked for. */
const TOO_MUCH = ["metadata-network-response-limit", ANSWER_CUT];

/**
 * Which candidates the tasks for all candidates asked a source about before.
 * A paper is saved some time after it was found, so the last day before a task
 * began is not relied on. Named papers are asked about whenever they are named.
 */
type Asked = (paper: AbstractPaper, source: AbstractSource) => boolean;
const DAY_MS = 86_400_000;
function askedBy(runs: readonly AbstractRun[]): Asked {
  const past = runs.flatMap(({ created_at, request, progress }) => {
    if (!progress || request.scope.kind !== "candidates") return [];
    const here = new Date(Date.parse(created_at) - DAY_MS).toISOString();
    return request.sources.flatMap((source, at) => {
      if (at > progress.source || (at === progress.source && !progress.cursor))
        return [];
      const end = at < progress.source ? request.through : progress.cursor;
      return [{ source, here, end }];
    });
  });
  return (paper, source) =>
    past.some(
      (run) =>
        run.source === source &&
        (run.end === null || paper.literature_id <= run.end) &&
        paper.intake_at < run.here,
    );
}
const NEVER: Asked = () => false;

interface AbstractFillPorts {
  readonly database: SqliteWorker;
  readonly metadata: MetadataRegistry;
  readonly repository: ExecutionRepository | null;
  readonly tasks: () => ProcessingTaskService | null;
  readonly clock?: CitationClock;
}

type SubmitOptions = {
  readonly key?: string;
  readonly signal?: AbortSignal | undefined;
};
type Submitted = {
  readonly job_id: string | null;
  /** Of the task that was there already, or the one begun. */
  readonly status: ExecutionJobStatus | null;
  readonly plan: AbstractFillPlan;
};

/** Fills in the abstracts papers lack, many papers to one request. */
export class AbstractFillService {
  private readonly clock: CitationClock;
  private submitting: Promise<unknown> = Promise.resolve();
  constructor(private readonly ports: AbstractFillPorts) {
    this.clock = ports.clock ?? citationClock;
  }

  /** Tells what it takes, or saves and starts the task; a second one for all candidates is the first. */
  submit(value: unknown, options: SubmitOptions = {}): Promise<Submitted> {
    // One after another: the second must see the first.
    const submitted = this.submitting.then(() => this.begin(value, options));
    this.submitting = submitted.catch(() => undefined);
    return submitted;
  }
  private async begin(
    value: unknown,
    options: SubmitOptions,
  ): Promise<Submitted> {
    const { scope, limit, preview } = parseAbstractFillRequest(value),
      { plan, through, sources } = await this.plan(
        scope,
        limit,
        options.signal,
      );
    if (preview || !plan.total) return { job_id: null, status: null, plan };
    const tasks = this.ports.tasks();
    if (!tasks) throw new ProductOperationError("processing-unavailable");
    const going = scope.kind === "candidates" && (await this.going());
    if (going) return { ...going, plan };
    const request: AbstractFillOperationRequest = {
        ...{ scope, sources, total: plan.total, through },
      },
      { job_id } = await tasks.submit({
        schema_version: 1,
        idempotency_key: options.key ?? `fill-abstracts-${randomUUID()}`,
        operations: [{ operation: "fill-abstracts", request }],
      });
    await tasks.start(job_id);
    return { job_id, status: "queued", plan };
  }

  /** The task for all candidates that is not over: there is only ever one. */
  async going() {
    const one = (await this.runs()).find(
      ({ status, request }) =>
        request.scope.kind === "candidates" &&
        !["completed", "cancelled"].includes(status),
    );
    return one ? { job_id: one.job_id, status: one.status } : null;
  }

  /** Counts what there is to ask; reads only. */
  async plan(
    scope: AbstractFillScope,
    limit: number | null = null,
    signal?: AbortSignal,
  ) {
    const { ports, sources } = this.sources(),
      asked = scope.kind === "candidates" ? askedBy(await this.runs()) : NEVER,
      requests = Object.fromEntries(sources.map((source) => [source, 0]));
    let total = 0,
      asked_before = 0,
      without_identifier = 0,
      through: LiteratureId | null = null;
    for await (const page of this.pages(scope, null, null)) {
      signal?.throwIfAborted();
      const wanted = new Map<AbstractSource, AbstractPaper[]>(
        sources.map((source) => [source, []]),
      );
      for (const paper of page) {
        const known = sources.filter((source) => keyOf(ports, source, paper)),
          open = known.filter((source) => !asked(paper, source));
        if (!known.length) without_identifier++;
        else if (!open.length) asked_before++;
        else total++;
        for (const source of open) wanted.get(source)!.push(paper);
        if (total === limit) {
          through = paper.literature_id;
          break;
        }
      }
      for (const [source, papers] of wanted)
        requests[source]! += [...batchesOf(ports.get(source)!, papers)].length;
      if (through) break;
    }
    const plan: AbstractFillPlan = {
      ...{ total, asked_before, without_identifier, requests },
    };
    return { plan, through, sources };
  }

  /** The body of the task. It goes on from the last place saved. */
  async run(
    jobId: string,
    targetId: string,
    request: AbstractFillOperationRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const ports = this.portsOf(request.sources),
      runs = await this.runs(),
      created = runs.find(({ job_id }) => job_id === jobId)!.created_at,
      asked =
        request.scope.kind === "candidates"
          ? askedBy(runs.filter(({ job_id }) => job_id !== jobId))
          : NEVER,
      open = (paper: AbstractPaper) =>
        request.sources.filter(
          (source) => keyOf(ports, source, paper) && !asked(paper, source),
        ),
      save = async (progress: AbstractFillProgress) => {
        await this.ports.repository!.appendMetadataEvent({
          event_id: randomUUID(),
          job_id: jobId,
          sequence: -1,
          kind: "abstract-fill-progress",
          payload: { target_id: targetId, progress },
          created_at: new Date().toISOString(),
        });
      };
    let now: AbstractFillProgress =
      (await this.read<AbstractFillProgress | null>({
        op: "progress",
        job_id: jobId,
      })) ?? ABSTRACT_FILL_START;
    if (now.waiting) await save((now = { ...now, waiting: null }));
    const count = (source: AbstractSource, more: "added" | "none", n = 1) => {
      const before = now.counts[source] ?? { added: 0, none: 0 };
      now = {
        ...now,
        waiting: null,
        counts: {
          ...now.counts,
          [source]: { ...before, [more]: before[more] + n },
        },
      };
    };
    while (now.source < request.sources.length) {
      const source = request.sources[now.source]!,
        port = ports.get(source)!,
        last = now.source === request.sources.length - 1;
      for await (const page of this.pages(
        request.scope,
        now.cursor,
        request.through,
      )) {
        const papers = page
          .filter(({ intake_at }) => intake_at <= created)
          .map((paper) => ({ paper, open: open(paper) }))
          .filter((one) => one.open.length > 0);
        const wanted = papers.flatMap((one) =>
          one.open.includes(source) ? [one.paper] : [],
        );
        let added = 0;
        for (const { kind, values } of batchesOf(port, wanted)) {
          const found = await this.ask(
            { source, kind, signal },
            [...values.keys()],
            async (waiting) => {
              now = { ...now, waiting };
              await save(now);
            },
          );
          // Not the numbers then, but the way of asking: nothing is known of them.
          if (!found && values.size > 1 && !port.refuses_unknown)
            throw new QueueTargetFailureError(ALL_REFUSED);
          await writeMetadataItems(
            this.ports.database,
            [...(found ?? [])],
            async ([value, observation]) => {
              const ids = values.get(value) ?? [],
                name = observation.provenance.source_record_id!,
                shared =
                  ids.length > 1
                    ? { by: ids, name: port.other_name?.(name) ?? name }
                    : undefined;
              for (const id of ids)
                if (
                  await addAbstract(
                    this.ports.database,
                    id,
                    observation,
                    shared,
                  )
                ) {
                  count(source, "added");
                  added++;
                }
            },
            signal,
            { least: AT_ONCE, settle: () => save(now) },
          );
        }
        count(source, "none", wanted.length - added);
        now = {
          ...now,
          cursor: page.at(-1)!.literature_id,
          settled: now.settled + (last ? papers.length - added : 0),
        };
        await save(now);
        if (signal.aborted) throw new QueueInterruptedError();
      }
      now = { ...now, source: now.source + 1, cursor: null };
    }
    now = { ...now, finished: true };
    await save(now);
    return { ...now };
  }

  /**
   * One request, seen through: short troubles are waited out, long ones pause
   * the task. Null when the source can read none of the numbers.
   */
  private async ask(
    at: {
      readonly source: AbstractSource;
      readonly kind: string;
      readonly signal: AbortSignal;
    },
    values: readonly string[],
    wait: (waiting: AbstractFillProgress["waiting"]) => Promise<void>,
  ): Promise<ReadonlyMap<string, MetadataObservation> | null> {
    const { source, kind, signal } = at;
    for (let tries = 0; ; tries++) {
      try {
        signal.throwIfAborted();
        return await this.ports.metadata.service.fetchAbstracts(
          source,
          kind,
          values,
          signal,
        );
      } catch (error) {
        if (signal.aborted) throw new QueueInterruptedError();
        if (!(error instanceof MetadataProviderFailure)) throw error;
        const { failure, retry_after_ms: declared } = error;
        const tooMuch = TOO_MUCH.includes(failure.code);
        if (
          tooMuch ||
          (failure.code === "metadata-provider-http" && !failure.retryable)
        ) {
          // One number the source cannot read spoils the request: find it.
          if (values.length === 1) return tooMuch ? new Map() : null;
          const half = Math.ceil(values.length / 2),
            one = await this.ask(at, values.slice(0, half), wait),
            other = await this.ask(at, values.slice(half), wait);
          return (one ?? other) && new Map([...(one ?? []), ...(other ?? [])]);
        }
        if (!failure.retryable) throw new QueueTargetFailureError(failure);
        const minutes = WAIT_MINUTES[tries],
          // A source that says “soon” and refuses again is not believed twice.
          ms = Math.max(
            declared ?? 0,
            tries || declared === undefined ? (minutes ?? 60) * 60_000 : 0,
          ),
          until = new Date(this.clock.now() + ms).toISOString();
        await wait({ source, code: failure.code, until });
        if (minutes === undefined || ms > LONGEST_WAIT_MS)
          throw new QueuePausedError(
            { ...failure, code: "abstract-source-waiting" },
            { source, until },
          );
        await this.clock.wait(ms, signal).catch(() => undefined);
      }
    }
  }

  private read<T>(request: AbstractFillRead): Promise<T> {
    return this.ports.database.run<T>({ kind: "abstract_fill", request });
  }
  private readonly runs = () =>
    this.read<readonly AbstractRun[]>({ op: "runs" });
  private async *pages(
    scope: AbstractFillScope,
    after: LiteratureId | null,
    through: LiteratureId | null,
  ): AsyncGenerator<readonly AbstractPaper[]> {
    for (;;) {
      const page = await this.read<readonly AbstractPaper[]>({
        ...{ op: "page", scope, after, through, limit: PAGE },
      });
      if (!page.length) return;
      yield page;
      after = page.at(-1)!.literature_id;
    }
  }
  /** Those the person left on for looking up papers, in the fixed order. */
  private sources() {
    const { lookup_selection } = this.ports.metadata,
      sources = ABSTRACT_SOURCES.filter((source) =>
        lookup_selection.includes(source),
      );
    if (!sources.length)
      throw new ProductOperationError("abstract-sources-unavailable");
    return { sources, ports: this.portsOf(sources) };
  }
  private readonly portsOf = (sources: readonly AbstractSource[]) =>
    new Map(
      sources.map((source) => [
        source,
        this.ports.metadata.service.abstractPort(source),
      ]),
    );
}

const keyOf = (
  ports: ReadonlyMap<AbstractSource, AbstractPort>,
  source: AbstractSource,
  { identifiers, openalex }: AbstractPaper,
) => ports.get(source)?.key({ record_id: openalex, identifiers }) ?? null;

/** Full requests, each of one kind of number; the papers, seldom two, by what is asked. */
function* batchesOf(port: AbstractPort, papers: readonly AbstractPaper[]) {
  const kinds = new Map<string, Map<string, LiteratureId[]>>();
  for (const { identifiers, openalex, literature_id } of papers) {
    const { kind, value } = port.key({ record_id: openalex, identifiers })!;
    if (!kinds.has(kind)) kinds.set(kind, new Map());
    const all = kinds.get(kind)!;
    all.set(value, [...(all.get(value) ?? []), literature_id]);
  }
  for (const [kind, all] of kinds) {
    const entries = [...all];
    for (let from = 0; from < entries.length; from += port.batch)
      yield { kind, values: new Map(entries.slice(from, from + port.batch)) };
  }
}
