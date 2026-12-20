import { randomUUID } from "node:crypto";
import type { IntakeBatchId, StableFailure } from "@sciretriever/contracts";
import {
  MetadataProgressError,
  type MetadataSourceRun,
} from "../application/jobs/metadata-progress.js";
import type { LiteratureIdentityService } from "../literature/identity.js";
import {
  finishIntake,
  startIntake,
  type IntakeOrigin,
} from "../literature/intake.js";
import {
  MetadataProviderFailure,
  topicSearchQuery,
  type MetadataProviderInvocation,
} from "../metadata/ports.js";
import type { MetadataService } from "../metadata/service.js";
import type { ObservationRepository } from "../storage/sqlite/repositories.js";
import type {
  DiscoveryPublication,
  SqliteWorker,
} from "../storage/sqlite/worker.js";
import { WriteAdmissionError } from "../storage/write-admission.js";
import { writeMetadataItems } from "./metadata-write.js";

export interface TopicDiscoveryRequest {
  readonly origin?: IntakeOrigin;
  readonly source_run?: MetadataSourceRun;
  readonly query: string;
  readonly year_from?: number | null;
  readonly year_to?: number | null;
  readonly providers: readonly {
    readonly provider_name: string;
    readonly scan_limit: number;
  }[];
  readonly signal?: AbortSignal;
}

export interface TopicDiscoveryReport {
  readonly discovery_run_id: string;
  readonly intake_batch_id: IntakeBatchId;
  readonly status: "COMPLETED" | "PARTIAL" | "FAILED" | "INTERRUPTED";
  readonly accepted_count: number;
  readonly matched_count: number;
  readonly source_results: readonly {
    readonly provider_name: string;
    readonly outcome: "EXHAUSTED" | "SCAN_LIMIT_REACHED" | "FAILED";
    readonly failure: StableFailure | null;
  }[];
}

const providerFailure = (reason: string): StableFailure => ({
  code: "metadata-discovery-provider",
  reason,
  action: "Retry the provider or inspect its readiness.",
  retryable: true,
});

function isCancelledError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(
    signal?.aborted &&
      (error === signal.reason ||
        (error instanceof WriteAdmissionError &&
          error.code === "write-admission-cancelled")),
  );
}

function validateTopicProviders(
  providers: TopicDiscoveryRequest["providers"],
): void {
  if (!Array.isArray(providers) || providers.length === 0)
    throw new TypeError("discovery providers must be non-empty");
  const providerNames = new Set<string>();
  for (const provider of providers) {
    if (
      !provider.provider_name.trim() ||
      providerNames.has(provider.provider_name)
    )
      throw new TypeError("discovery providers must have unique names");
    if (!Number.isSafeInteger(provider.scan_limit) || provider.scan_limit < 1)
      throw new TypeError("discovery scan limit must be positive");
    providerNames.add(provider.provider_name);
  }
}

export class TopicDiscoveryService {
  constructor(
    private readonly metadata: Pick<MetadataService, "searchTopicProvider">,
    private readonly identity: Pick<LiteratureIdentityService, "observe">,
    private readonly observations: ObservationRepository,
    private readonly database: SqliteWorker,
  ) {}

  async run(request: TopicDiscoveryRequest): Promise<TopicDiscoveryReport> {
    const query = topicSearchQuery(
      request.query,
      request.year_from ?? null,
      request.year_to ?? null,
    );
    validateTopicProviders(request.providers);
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const batchId = await this.database.writeMetadataSegment(async () => {
      await this.database.startTopicDiscovery({
        run: {
          discovery_run_id: runId,
          kind: "topic",
          status: "RUNNING",
          started_at: startedAt,
          query: query.query,
          year_from: query.year_from,
          year_to: query.year_to,
        },
        providers: request.providers,
      });
      return startIntake(
        this.database,
        "topic",
        query.query,
        {
          query: query.query,
          year_from: query.year_from,
          year_to: query.year_to,
          providers: request.providers.map((p) => p.provider_name),
        },
        request.origin,
        runId,
      );
    });
    const settle = (
      status: TopicDiscoveryReport["status"],
      outcomes: TopicDiscoveryReport["source_results"],
    ) =>
      this.database.writeMetadataSegment(async () => {
        await this.database.finishTopicDiscovery(runId, status, outcomes);
        await finishIntake(
          this.database,
          batchId,
          status.toLowerCase() as Lowercase<TopicDiscoveryReport["status"]>,
          runId,
          outcomes.filter((s) => s.outcome !== "EXHAUSTED").length,
        );
      });
    let settled = false;
    try {
      const sourceResults: Array<
        DiscoveryPublication["source_results"][number]
      > = [];
      const counts = { accepted: 0, matched: 0 };
      let interrupted = request.signal?.aborted ?? false;
      for (const provider of request.providers) {
        if (interrupted) break;
        const progress = await request.source_run?.begin(
          provider.provider_name,
          "topic-search",
          runId,
        );
        let invocation: MetadataProviderInvocation;
        try {
          const invoke = () =>
            this.metadata.searchTopicProvider(
              provider.provider_name,
              query,
              provider.scan_limit,
              request.signal,
              progress ? () => progress.returned(1) : undefined,
            );
          invocation = progress ? await progress.run(invoke) : await invoke();
        } catch (error) {
          if (error instanceof MetadataProgressError) throw error;
          if (request.signal?.aborted) {
            await progress?.finish("cancelled");
            interrupted = true;
            break;
          }
          const failure =
            error instanceof MetadataProviderFailure
              ? error.failure
              : providerFailure(
                  "The metadata provider could not complete discovery.",
                );
          await progress?.failure(failure.code, error);
          sourceResults.push({
            provider_name: provider.provider_name,
            outcome: "FAILED",
            failure,
          });
          continue;
        }
        if (invocation.outcome === "INTERRUPTED" || request.signal?.aborted) {
          await progress?.finish("cancelled");
          interrupted = true;
          break;
        }
        const ingested = await this.ingestInvocation(
          runId,
          batchId,
          query,
          invocation,
          counts,
          progress,
          request.signal,
        );
        if (!ingested) {
          await progress?.finish("cancelled");
          interrupted = true;
          break;
        }
        sourceResults.push({
          provider_name: provider.provider_name,
          outcome: invocation.outcome,
          failure: invocation.failure,
        });
        if (invocation.failure)
          await progress?.failure(invocation.failure.code);
        else
          await progress?.finish(
            invocation.raw_item_count > 0 ? "hit" : "miss",
          );
      }
      if (request.signal?.aborted) interrupted = true;
      const status: TopicDiscoveryReport["status"] = interrupted
        ? "INTERRUPTED"
        : sourceResults.length === 0 ||
            sourceResults.every((item) => item.outcome === "FAILED")
          ? "FAILED"
          : sourceResults.some((item) => item.outcome === "FAILED")
            ? "PARTIAL"
            : "COMPLETED";
      await settle(status, sourceResults);
      settled = true;
      return Object.freeze({
        intake_batch_id: batchId,
        discovery_run_id: runId,
        status,
        accepted_count: counts.accepted,
        matched_count: counts.matched,
        source_results: Object.freeze(sourceResults),
      });
    } finally {
      if (!settled) await settle("INTERRUPTED", []);
    }
  }

  private async ingestInvocation(
    runId: string,
    batchId: IntakeBatchId,
    query: ReturnType<typeof topicSearchQuery>,
    invocation: MetadataProviderInvocation,
    counts: { accepted: number; matched: number },
    progress: Awaited<ReturnType<MetadataSourceRun["begin"]>> | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      await writeMetadataItems(
        this.database,
        invocation.relations,
        async (relation) => {
          await this.observations.publishProviderRelation(relation);
        },
        signal,
      );
      await writeMetadataItems(
        this.database,
        invocation.observations,
        async (observation) => {
          const year = observation.metadata.publication_year;
          if (
            (query.year_from !== null || query.year_to !== null) &&
            (year === null ||
              (query.year_from !== null && year < query.year_from) ||
              (query.year_to !== null && year > query.year_to))
          ) {
            await progress?.rejected();
            return;
          }
          const decision = await this.identity.observe(observation, {
            intake_batch_id: batchId,
          });
          if (decision.disposition !== "accepted" || !decision.literature_id) {
            await progress?.rejected();
            return;
          }
          counts.accepted += decision.created ? 1 : 0;
          counts.matched += decision.created ? 0 : 1;
          // A deleted paper stays in recently deleted; the batch still records it.
          const literature = await this.database.getLiteratureIds(
            decision.literature_id,
            true,
          );
          if (!literature)
            throw new Error("discovery identity refers to missing Literature");
          await progress?.observed(
            literature.meta_literature_id,
            decision.created,
          );
          await progress?.included(literature.meta_literature_id);
          await this.database.appendTopicCause(runId, {
            meta_literature_id: literature.meta_literature_id,
            metadata_observation_id: observation.observation_id,
            actual_literature_id: literature.literature_id,
          });
        },
        signal,
      );
      return true;
    } catch (error) {
      if (isCancelledError(error, signal)) return false;
      throw error;
    }
  }
}
