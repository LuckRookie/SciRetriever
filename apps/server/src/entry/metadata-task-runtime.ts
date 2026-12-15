import {
  parseMetadataTaskRequest,
  type MetadataTaskRequest,
} from "@sciretriever/contracts";
import {
  MetadataProgressError,
  MetadataSourceRun,
  type MetadataSourceRecorder,
} from "../application/jobs/metadata-progress.js";
import { MetadataProviderFailure } from "../metadata/ports.js";
import type { MetadataRegistry } from "../metadata/registry.js";
import type { LiteratureIdentityService } from "../literature/identity.js";
import type { LiteratureQueryService } from "../literature/query.js";
import type { ExecutionRepository } from "../storage/execution/repository.js";
import type {
  TopicDiscoveryService,
  CitationDiscoveryService,
} from "./discovery.js";
import { sourceProblem } from "../providers/shared/source-problem.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { writeMetadataItems } from "./metadata-write.js";

const LOOKUP_FETCH_CONCURRENCY = 2;

type LookupPorts = {
  registry: MetadataRegistry;
  identity: LiteratureIdentityService;
  library: LiteratureQueryService;
  database: SqliteWorker;
};

type LookupTaskItem = {
  readonly provider_name: string;
  readonly scan_limit: number;
  readonly key: {
    readonly record_id: string | null;
    readonly identifiers: readonly {
      readonly namespace: string;
      readonly value: string;
    }[];
  };
};

type LookupResult = Awaited<
  ReturnType<MetadataRegistry["service"]["lookupProvider"]>
>;

type LookupFetchOutcome =
  | { readonly kind: "skipped" }
  | {
      readonly kind: "fetched";
      readonly record: MetadataSourceRecorder;
      readonly result: LookupResult;
    }
  | { readonly kind: "cancelled"; readonly record: MetadataSourceRecorder }
  | {
      readonly kind: "failed";
      readonly record: MetadataSourceRecorder;
      readonly error: unknown;
    }
  | { readonly kind: "fatal"; readonly error: unknown };

async function admitLookupResult(
  ports: LookupPorts,
  task: LookupTaskItem,
  record: MetadataSourceRecorder,
  result: LookupResult,
  signal: AbortSignal,
): Promise<{
  readonly hit: boolean;
  readonly failed: boolean;
  readonly interrupted: boolean;
}> {
  let hit = false;
  try {
    signal.throwIfAborted();
    await writeMetadataItems(
      ports.database,
      result.observations,
      async (observation) => {
        signal.throwIfAborted();
        const matches =
          observation.provenance.source_name === task.provider_name &&
          ((task.key.record_id !== null &&
            task.key.record_id === observation.provenance.source_record_id) ||
            task.key.identifiers.some((i) =>
              observation.metadata.identifiers.some(
                (other) =>
                  i.namespace === other.namespace && i.value === other.value,
              ),
            ));
        if (!matches) {
          await record.rejected();
          return;
        }
        const decision = await ports.identity.observe(observation, { signal });
        hit = true;
        if (decision.disposition !== "accepted") {
          await record.rejected();
          return;
        }
        await record.observed(decision.meta_literature_id, decision.created);
        await record.included(decision.meta_literature_id);
      },
      signal,
    );
  } catch (error) {
    if (error instanceof MetadataProgressError) throw error;
    if (signal.aborted) {
      await record.finish("cancelled").catch(() => {});
      return { hit, failed: false, interrupted: true };
    }
    throw error;
  }
  if (signal.aborted) {
    await record.finish("cancelled").catch(() => {});
    return { hit, failed: false, interrupted: true };
  }
  if (result.failure) {
    await record.failure(result.failure.code);
    return { hit, failed: true, interrupted: false };
  }
  await record.finish(hit ? "hit" : "miss");
  return { hit, failed: false, interrupted: false };
}

function startLookupFetchPool(
  ports: LookupPorts,
  source_run: MetadataSourceRun,
  literatureId: string,
  tasks: readonly LookupTaskItem[],
  fetchController: AbortController,
) {
  const slotResolvers: (((value: LookupFetchOutcome) => void) | undefined)[] =
    [];
  const slotPromises = tasks.map(
    (_, index) =>
      new Promise<LookupFetchOutcome>((resolve) => {
        slotResolvers[index] = resolve;
      }),
  );
  const settleSlot = (index: number, outcome: LookupFetchOutcome) => {
    const resolve = slotResolvers[index];
    if (!resolve) return;
    slotResolvers[index] = undefined;
    resolve(outcome);
  };
  let nextIndex = 0;
  let stopLaunching = false;
  let beginChain: Promise<void> = Promise.resolve();
  const fetchOne = async (index: number): Promise<LookupFetchOutcome> => {
    const task = tasks[index]!;
    let record: MetadataSourceRecorder | null = null;
    try {
      const begin = beginChain.then(async () => {
        if (stopLaunching || fetchController.signal.aborted) return null;
        return source_run.begin(task.provider_name, "lookup", literatureId);
      });
      beginChain = begin.then(
        () => undefined,
        () => undefined,
      );
      record = await begin;
      if (!record) return { kind: "skipped" };
      const activeRecord = record;
      const result = await activeRecord.run(() =>
        ports.registry.service.lookupProvider(
          {
            provider_name: task.provider_name,
            scan_limit: task.scan_limit,
            key: task.key,
          },
          fetchController.signal,
          () => activeRecord.returned(1),
        ),
      );
      if (result.outcome === "INTERRUPTED" || fetchController.signal.aborted)
        return { kind: "cancelled", record: activeRecord };
      return { kind: "fetched", record: activeRecord, result };
    } catch (error) {
      if (error instanceof MetadataProgressError || !record) {
        stopLaunching = true;
        fetchController.abort();
        return { kind: "fatal", error };
      }
      if (fetchController.signal.aborted) return { kind: "cancelled", record };
      return { kind: "failed", record, error };
    }
  };
  const workers = Array.from(
    { length: Math.min(LOOKUP_FETCH_CONCURRENCY, tasks.length) },
    async () => {
      while (!stopLaunching && !fetchController.signal.aborted) {
        const index = nextIndex++;
        if (index >= tasks.length) break;
        settleSlot(index, await fetchOne(index));
      }
    },
  );
  void Promise.all(workers).then(() => {
    for (let i = 0; i < tasks.length; i++) settleSlot(i, { kind: "skipped" });
  });
  return {
    slotPromises,
    workers,
    stop: () => {
      stopLaunching = true;
      fetchController.abort();
    },
  };
}

async function runLookupForLiterature(
  ports: LookupPorts,
  source_run: MetadataSourceRun,
  literatureId: string,
  providers: readonly {
    readonly source: string;
    readonly scan_limit: number;
  }[],
  signal: AbortSignal,
): Promise<{
  readonly calls: number;
  readonly errors: number;
  readonly matched: number;
  readonly interrupted: boolean;
}> {
  const detail = await ports.library.detail(literatureId);
  const tasks: LookupTaskItem[] = providers.map((p) => ({
    provider_name: p.source,
    scan_limit: p.scan_limit,
    key: {
      record_id:
        detail.metadata_observations.find(
          (o) => o.provenance.source_name === p.source,
        )?.provenance.source_record_id ?? null,
      identifiers: detail.literature.metadata.identifiers,
    },
  }));
  if (!tasks.length)
    return { calls: 0, errors: 0, matched: 0, interrupted: false };

  const fetchController = new AbortController();
  const onAbort = () => fetchController.abort();
  if (signal.aborted) fetchController.abort();
  else signal.addEventListener("abort", onAbort, { once: true });

  const pool = startLookupFetchPool(
    ports,
    source_run,
    literatureId,
    tasks,
    fetchController,
  );
  let calls = 0,
    errors = 0,
    matched = 0,
    interrupted = false;
  let fatalError: unknown = null;
  try {
    for (let i = 0; i < tasks.length; i++) {
      const outcome = await pool.slotPromises[i]!;
      if (outcome.kind === "skipped") {
        if (signal.aborted) interrupted = true;
        continue;
      }
      if (outcome.kind === "fatal") {
        if (fatalError === null) fatalError = outcome.error;
        continue;
      }
      if (interrupted || fatalError !== null || signal.aborted) {
        await outcome.record.finish("cancelled").catch(() => {});
        if (signal.aborted) interrupted = true;
        continue;
      }
      calls++;
      if (outcome.kind === "cancelled") {
        pool.stop();
        await outcome.record.finish("cancelled");
        interrupted = true;
        continue;
      }
      if (outcome.kind === "failed") {
        errors++;
        await outcome.record.failure(
          outcome.error instanceof MetadataProviderFailure
            ? outcome.error.failure.code
            : "metadata-source-failed",
          outcome.error,
        );
        continue;
      }
      const admitted = await admitLookupResult(
        ports,
        tasks[i]!,
        outcome.record,
        outcome.result,
        signal,
      );
      if (admitted.hit) matched++;
      if (admitted.failed) errors++;
      if (admitted.interrupted) {
        pool.stop();
        interrupted = true;
      }
    }
  } finally {
    pool.stop();
    signal.removeEventListener("abort", onAbort);
    await Promise.allSettled(pool.workers);
    for (let i = 0; i < tasks.length; i++) {
      const outcome = await pool.slotPromises[i]!;
      if (outcome.kind !== "skipped" && outcome.kind !== "fatal")
        await outcome.record.finish("cancelled").catch(() => {});
    }
  }
  if (fatalError !== null) throw fatalError;
  return { calls, errors, matched, interrupted };
}

function presentDiscoveryReport(
  report:
    | Awaited<ReturnType<TopicDiscoveryService["run"]>>
    | Awaited<ReturnType<CitationDiscoveryService["run"]>>,
) {
  return {
    ...report,
    source_results: report.source_results.map(({ failure, ...row }) => ({
      ...row,
      problem: failure ? sourceProblem(failure.code, "metadata") : null,
    })),
  };
}

export async function executeMetadataTask(
  ports: {
    registry: MetadataRegistry;
    identity: LiteratureIdentityService;
    library: LiteratureQueryService;
    database: SqliteWorker;
    repository: ExecutionRepository;
    topic: TopicDiscoveryService;
    citations: CitationDiscoveryService;
  },
  value: MetadataTaskRequest,
  signal: AbortSignal,
  jobId: string,
  targetId: string,
): Promise<Record<string, unknown>> {
  const request = parseMetadataTaskRequest(value),
    source_run = new MetadataSourceRun(ports.repository, jobId, targetId);
  if (request.kind === "topic")
    return {
      ...presentDiscoveryReport(
        await ports.topic.run({
          query: request.query,
          year_from: request.year_from,
          year_to: request.year_to,
          providers: request.providers.map((p) => ({
            provider_name: p.source,
            scan_limit: p.scan_limit,
          })),
          signal,
          source_run,
        }),
      ),
    };
  if (request.kind === "citation")
    return {
      ...presentDiscoveryReport(
        await ports.citations.run({
          seed_literature_ids: request.seed_literature_ids,
          direction: request.direction,
          max_depth: request.max_depth,
          result_limit: request.result_limit,
          providers: request.providers.map((p) => ({
            provider_name: p.source,
            scan_limit: p.scan_limit,
          })),
          signal,
          source_run,
        }),
      ),
    };
  let calls = 0,
    errors = 0,
    matched = 0,
    interrupted = false;
  for (const literatureId of request.literature_ids) {
    if (signal.aborted) {
      interrupted = true;
      break;
    }
    const one = await runLookupForLiterature(
      ports,
      source_run,
      literatureId,
      request.providers,
      signal,
    );
    calls += one.calls;
    errors += one.errors;
    matched += one.matched;
    if (one.interrupted) {
      interrupted = true;
      break;
    }
  }
  return {
    kind: "lookup",
    status: interrupted
      ? "INTERRUPTED"
      : errors === calls && errors > 0
        ? "FAILED"
        : errors
          ? "PARTIAL"
          : "COMPLETED",
    literature_count: request.literature_ids.length,
    matched_count: matched,
  };
}
