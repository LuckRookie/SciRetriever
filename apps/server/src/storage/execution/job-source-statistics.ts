import {
  combineSourceDetails,
  ContractValidationError,
  parseSourceStatistics,
  sourceProblemForCode,
  type AcquisitionAttempt,
  type MetadataSourceMetrics,
  type MetadataSourceRecord,
  type PdfSourceResult,
  type SourceProblem,
  type SourceStatistics,
  type SourceStatisticsRequest,
} from "@sciretriever/contracts";
import type { ExecutionEvent } from "../sqlite/worker.js";

const events: typeof import("./source-result-events.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./source-result-events.ts"
      : "./source-result-events.js",
    import.meta.url,
  ).href
);

export const JOB_SOURCE_STATISTICS_SCHEMA_VERSION = 1 as const;

export const SOURCE_STATISTICS_EVENT_KINDS_SQL =
  "('acquisition-attempt','metadata-source','pdf-source-result')";

/**
 * SQL predicate selecting only the source events that affect `SourceStatistics`:
 * all PDF events, metadata `started`/`requested`/`finished`, and `topic-search`
 * `included` events (skipping `returned`, `observed`, `rejected`, and
 * non-topic-search `included`, which account for ~95% of large catalogs).
 */
export const SOURCE_STATISTICS_EVENT_FILTER_SQL = (alias: string) =>
  `(${alias}.kind IN ('acquisition-attempt','pdf-source-result') OR (${alias}.kind='metadata-source' AND (json_extract(${alias}.payload_json,'$.progress.phase') IN ('started','requested','finished') OR (json_extract(${alias}.payload_json,'$.progress.phase')='included' AND json_extract(${alias}.payload_json,'$.progress.purpose')='topic-search'))))`;

export interface JobSourceProblemSummary {
  readonly display: SourceProblem["display"];
  readonly diagnostics: readonly SourceProblem["technical_details"]["diagnostics"][number][];
}

export interface JobMetadataSourceSummary {
  readonly source: string;
  readonly purposes: readonly MetadataSourceRecord["purpose"][];
  readonly topic_coverage_numerator: number;
  readonly topic_coverage_denominator: number;
  readonly topic_covered_results: number;
  readonly topic_merged_results: number;
  readonly lookup_attempted: number;
  readonly lookup_hit: number;
  readonly reference_attempted: number;
  readonly reference_hit: number;
  readonly requested: number;
  readonly errors: number;
  readonly problems: readonly JobSourceProblemSummary[];
}

export interface JobPdfSourceSummary {
  readonly source: string;
  readonly stage: AcquisitionAttempt["stage"];
  readonly attempted: number;
  readonly obtained: number;
  readonly obtained_without_request: number;
  readonly requests: number;
  readonly errors: number;
  readonly problems: readonly JobSourceProblemSummary[];
}

export interface JobSourceStatisticsSummary {
  readonly schema_version: typeof JOB_SOURCE_STATISTICS_SCHEMA_VERSION;
  readonly first_event_rowid: number | null;
  readonly metadata: {
    readonly topic_searches: number;
    readonly lookup_documents: number;
    readonly reference_documents: number;
    readonly sources: readonly JobMetadataSourceSummary[];
  };
  readonly pdf: {
    readonly documents: number;
    readonly obtained: number;
    readonly not_obtained: number;
    readonly unknown: number;
    readonly sources: readonly JobPdfSourceSummary[];
  };
}

export const EMPTY_JOB_SOURCE_STATISTICS_SUMMARY: JobSourceStatisticsSummary =
  Object.freeze({
    schema_version: JOB_SOURCE_STATISTICS_SCHEMA_VERSION,
    first_event_rowid: null,
    metadata: Object.freeze({
      topic_searches: 0,
      lookup_documents: 0,
      reference_documents: 0,
      sources: Object.freeze([]),
    }),
    pdf: Object.freeze({
      documents: 0,
      obtained: 0,
      not_obtained: 0,
      unknown: 0,
      sources: Object.freeze([]),
    }),
  });

function groupItem<K, V>(groups: Map<K, V[]>, key: K, value: V) {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

function groupProblems(
  values: readonly (SourceProblem | null)[],
): JobSourceProblemSummary[] {
  const grouped = new Map<SourceProblem["display"], SourceProblem[]>();
  for (const p of values) if (p) groupItem(grouped, p.display, p);
  return [...grouped].map(([display, ps]) => ({
    display,
    diagnostics: combineSourceDetails(ps).diagnostics,
  }));
}

function mergeProblemSummaries(
  values: readonly JobSourceProblemSummary[],
): SourceProblem[] {
  const grouped = new Map<SourceProblem["display"], SourceProblem[]>();
  for (const item of values)
    groupItem(grouped, item.display, {
      display: item.display,
      technical_details: { diagnostics: item.diagnostics },
    });
  return [...grouped].map(([display, ps]) => ({
    display,
    technical_details: combineSourceDetails(ps),
  }));
}

interface MetadataState {
  readonly job: string;
  readonly target: string;
  readonly row: MetadataSourceRecord;
  readonly included: Set<string>;
}

interface PdfState {
  readonly job: string;
  readonly literature: string;
  readonly attempts: AcquisitionAttempt[];
  published: PdfSourceResult | null;
  terminal: boolean;
  legacyHit: AcquisitionAttempt | null;
}

export interface JobSourceEventRow {
  readonly rowid: number;
  readonly job_id: string;
  readonly kind: string;
  readonly payload: unknown;
}

/**
 * Summarize all source events of one execution job into an exact, additive
 * `JobSourceStatisticsSummary` matching `SourceResultAggregation.statistics`.
 */
export function summarizeJobSourceEvents(
  rows: readonly JobSourceEventRow[],
): JobSourceStatisticsSummary {
  if (!rows.length) return EMPTY_JOB_SOURCE_STATISTICS_SUMMARY;
  const metadata = new Map<string, MetadataState>();
  const pdf = new Map<string, PdfState>();
  let firstRowid: number | null = null;

  for (const event of rows) {
    if (firstRowid === null || event.rowid < firstRowid)
      firstRowid = event.rowid;
    if (event.kind === "metadata-source") {
      const { progress, target } = events.readMetadataProgress(event.payload);
      const key = event.job_id + ":" + progress.record_id;
      const existing = metadata.get(key);
      if (progress.phase === "started") {
        if (existing) throw new ContractValidationError();
        metadata.set(key, {
          job: event.job_id,
          target,
          row: events.startMetadataRecord(progress),
          included: new Set(),
        });
        continue;
      }
      if (!existing) throw new ContractValidationError();
      const row = events.updateMetadataRecord(
        existing.row,
        existing.target === target,
        progress,
        (id) => existing.included.add(id).size,
      );
      metadata.set(key, { ...existing, row });
      continue;
    }
    if (
      event.kind !== "acquisition-attempt" &&
      event.kind !== "pdf-source-result"
    )
      continue;
    const { target, attempt, final } = events.readPdfEvent(
      event as Pick<ExecutionEvent, "kind" | "payload">,
    );
    const key = event.job_id + ":" + target;
    let state = pdf.get(key);
    if (!state) {
      state = {
        job: event.job_id,
        literature: target,
        attempts: [],
        published: null,
        terminal: false,
        legacyHit: null,
      };
      pdf.set(key, state);
    }
    if (final) {
      state.terminal = true;
      if (final.result === "obtained") state.published = final;
    } else if (attempt) {
      state.attempts.push(attempt);
      if (attempt.result === "hit") state.legacyHit = attempt;
    }
  }

  const states = [...metadata.values()];
  const groups = new Map<string, MetadataState[]>();
  const topicScopes = new Map<string, Set<string>>();
  for (const s of states) {
    groupItem(groups, s.row.source, s);
    if (s.row.purpose === "topic-search" && s.row.role === "primary") {
      const scope = s.job + ":" + s.target;
      const ids = topicScopes.get(scope) ?? new Set<string>();
      for (const id of s.included) ids.add(id);
      topicScopes.set(scope, ids);
    }
  }
  const metadataSources: JobMetadataSourceSummary[] = [...groups].map(
    ([source, items]) => {
      const ps = items.filter((s) => s.row.role === "primary");
      const requested = items.filter((s) => s.row.requested);
      const purposes = [...new Set(items.map((s) => s.row.purpose))];
      const unitCounts = (purpose: MetadataSourceRecord["purpose"]) => {
        const calls = ps.filter(
          (s) => s.row.purpose === purpose && s.row.requested,
        );
        const units = new Set(
          calls.map((s) => [s.job, s.target, s.row.unit_id].join(":")),
        );
        const found = new Set(
          calls
            .filter((s) => s.row.result === "hit")
            .map((s) => [s.job, s.target, s.row.unit_id].join(":")),
        );
        return { attempted: units.size, hit: found.size };
      };
      const searches = new Map<string, Set<string>>();
      for (const s of ps.filter(
        (s) => s.row.purpose === "topic-search" && s.row.requested,
      )) {
        const key = s.job + ":" + s.target;
        const ids = searches.get(key) ?? new Set<string>();
        for (const id of s.included) ids.add(id);
        searches.set(key, ids);
      }
      let numerator = 0;
      let denominator = 0;
      let covered = 0;
      let merged = 0;
      for (const [scope, ids] of searches) {
        const size = topicScopes.get(scope)?.size ?? 0;
        if (!size) continue;
        numerator += ids.size / size;
        denominator++;
        covered += ids.size;
        merged += size;
      }
      const lookup = unitCounts("lookup");
      const reference = unitCounts("reference-query");
      return {
        source,
        purposes,
        topic_coverage_numerator: numerator,
        topic_coverage_denominator: denominator,
        topic_covered_results: covered,
        topic_merged_results: merged,
        lookup_attempted: lookup.attempted,
        lookup_hit: lookup.hit,
        reference_attempted: reference.attempted,
        reference_hit: reference.hit,
        requested: requested.length,
        errors: requested.filter((s) => s.row.result === "error").length,
        problems: groupProblems(items.map((s) => s.row.problem)),
      };
    },
  );
  const countUnits = (purpose: MetadataSourceRecord["purpose"]) =>
    new Set(
      states
        .filter(
          (s) =>
            s.row.purpose === purpose &&
            s.row.role === "primary" &&
            s.row.requested,
        )
        .map((s) => [s.job, s.target, s.row.unit_id].join(":")),
    ).size;

  const documents = [...pdf.values()];
  const pdfBySource = new Map<
    string,
    {
      stage: AcquisitionAttempt["stage"];
      attempts: Set<string>;
      obtained: Set<string>;
      requests: number;
      errors: number;
      problems: SourceProblem[];
    }
  >();
  const pdfRow = (source: string, stage: AcquisitionAttempt["stage"]) => {
    let value = pdfBySource.get(source);
    if (!value) {
      value = {
        stage,
        attempts: new Set(),
        obtained: new Set(),
        requests: 0,
        errors: 0,
        problems: [],
      };
      pdfBySource.set(source, value);
    }
    if (value.stage !== stage) throw new ContractValidationError();
    return value;
  };
  let obtained = 0;
  let notObtained = 0;
  let unknown = 0;
  for (const d of documents) {
    const unit = d.job + ":" + d.literature;
    for (const a of d.attempts) {
      const r = pdfRow(a.source, a.stage);
      const facts = events.pdfAttemptFacts(a);
      if (facts.requested) {
        r.attempts.add(unit);
        r.requests++;
        if (facts.error) r.errors++;
      }
      if (facts.problem)
        r.problems.push(
          a.problem ??
            sourceProblemForCode(a.code ?? "pdf-source-failed", "pdf"),
        );
    }
    const channel = d.published ?? d.legacyHit;
    if (channel?.source && channel.stage) {
      pdfRow(channel.source, channel.stage).obtained.add(unit);
      obtained++;
    } else if (d.terminal) notObtained++;
    else unknown++;
  }
  const pdfSources: JobPdfSourceSummary[] = [...pdfBySource].map(
    ([source, r]) => ({
      source,
      stage: r.stage,
      attempted: r.attempts.size,
      obtained: r.obtained.size,
      obtained_without_request: [...r.obtained].filter(
        (id) => !r.attempts.has(id),
      ).length,
      requests: r.requests,
      errors: r.errors,
      problems: groupProblems(r.problems),
    }),
  );

  return {
    schema_version: JOB_SOURCE_STATISTICS_SCHEMA_VERSION,
    first_event_rowid: firstRowid,
    metadata: {
      topic_searches: countUnits("topic-search"),
      lookup_documents: countUnits("lookup"),
      reference_documents: countUnits("reference-query"),
      sources: metadataSources,
    },
    pdf: {
      documents: documents.length,
      obtained,
      not_obtained: notObtained,
      unknown,
      sources: pdfSources,
    },
  };
}

/** Combine per-job materialized summaries into a `SourceStatistics` payload. */
export function combineJobSourceStatistics(
  entries: readonly JobSourceStatisticsSummary[],
  request: SourceStatisticsRequest,
  asOf: string,
  recordedSince: string | null,
  providerCapabilities: (
    source: string,
  ) => readonly MetadataSourceRecord["purpose"][],
): SourceStatistics {
  const ordered = [...entries].sort(
    (a, b) =>
      (a.first_event_rowid ?? Number.MAX_SAFE_INTEGER) -
      (b.first_event_rowid ?? Number.MAX_SAFE_INTEGER),
  );

  let topicSearches = 0;
  let lookupDocuments = 0;
  let referenceDocuments = 0;
  const metaBySource = new Map<
    string,
    {
      purposes: Set<MetadataSourceRecord["purpose"]>;
      topicNum: number;
      topicDen: number;
      topicCovered: number;
      topicMerged: number;
      lookupAttempted: number;
      lookupHit: number;
      refAttempted: number;
      refHit: number;
      requested: number;
      errors: number;
      problems: JobSourceProblemSummary[];
    }
  >();

  let pdfDocuments = 0;
  let pdfObtained = 0;
  let pdfNotObtained = 0;
  let pdfUnknown = 0;
  const pdfBySource = new Map<
    string,
    {
      stage: AcquisitionAttempt["stage"];
      attempted: number;
      obtained: number;
      without: number;
      requests: number;
      errors: number;
      problems: JobSourceProblemSummary[];
    }
  >();

  for (const entry of ordered) {
    topicSearches += entry.metadata.topic_searches;
    lookupDocuments += entry.metadata.lookup_documents;
    referenceDocuments += entry.metadata.reference_documents;
    for (const s of entry.metadata.sources) {
      let acc = metaBySource.get(s.source);
      if (!acc) {
        acc = {
          purposes: new Set(),
          topicNum: 0,
          topicDen: 0,
          topicCovered: 0,
          topicMerged: 0,
          lookupAttempted: 0,
          lookupHit: 0,
          refAttempted: 0,
          refHit: 0,
          requested: 0,
          errors: 0,
          problems: [],
        };
        metaBySource.set(s.source, acc);
      }
      for (const p of s.purposes) acc.purposes.add(p);
      acc.topicNum += s.topic_coverage_numerator;
      acc.topicDen += s.topic_coverage_denominator;
      acc.topicCovered += s.topic_covered_results;
      acc.topicMerged += s.topic_merged_results;
      acc.lookupAttempted += s.lookup_attempted;
      acc.lookupHit += s.lookup_hit;
      acc.refAttempted += s.reference_attempted;
      acc.refHit += s.reference_hit;
      acc.requested += s.requested;
      acc.errors += s.errors;
      for (const p of s.problems) acc.problems.push(p);
    }

    pdfDocuments += entry.pdf.documents;
    pdfObtained += entry.pdf.obtained;
    pdfNotObtained += entry.pdf.not_obtained;
    pdfUnknown += entry.pdf.unknown;
    for (const s of entry.pdf.sources) {
      let acc = pdfBySource.get(s.source);
      if (!acc) {
        acc = {
          stage: s.stage,
          attempted: 0,
          obtained: 0,
          without: 0,
          requests: 0,
          errors: 0,
          problems: [],
        };
        pdfBySource.set(s.source, acc);
      }
      if (acc.stage !== s.stage) throw new ContractValidationError();
      acc.attempted += s.attempted;
      acc.obtained += s.obtained;
      acc.without += s.obtained_without_request;
      acc.requests += s.requests;
      acc.errors += s.errors;
      for (const p of s.problems) acc.problems.push(p);
    }
  }

  const metadataSources: MetadataSourceMetrics[] = [...metaBySource]
    .map(([source, acc]) => {
      const capabilities = providerCapabilities(source);
      const supported = (p: MetadataSourceRecord["purpose"]) =>
        capabilities.includes(p) || acc.purposes.has(p);
      const problems = mergeProblemSummaries(acc.problems);
      return {
        source,
        topic_coverage: supported("topic-search")
          ? {
              ...events.sourceRatio(
                Math.min(acc.topicNum, acc.topicDen),
                acc.topicDen,
              ),
              method: "mean-per-search" as const,
              covered_results: acc.topicCovered,
              merged_results: acc.topicMerged,
            }
          : null,
        lookup_hit: supported("lookup")
          ? events.sourceRatio(acc.lookupHit, acc.lookupAttempted)
          : null,
        reference_hit: supported("reference-query")
          ? events.sourceRatio(acc.refHit, acc.refAttempted)
          : null,
        error_rate: events.sourceRatio(acc.errors, acc.requested),
        problems,
        technical_details: combineSourceDetails(problems),
      };
    })
    .sort(
      (a, b) =>
        (b.topic_coverage?.ratio ?? -1) - (a.topic_coverage?.ratio ?? -1) ||
        a.source.localeCompare(b.source),
    );

  const pdfSources = [...pdfBySource]
    .map(([source, acc]) => {
      const problems = mergeProblemSummaries(acc.problems);
      return {
        source,
        stage: acc.stage,
        attempted: acc.attempted,
        obtained: acc.obtained,
        obtained_without_request: acc.without,
        requests: acc.requests,
        errors: acc.errors,
        attempt_rate: events.sourceRatio(acc.attempted, pdfDocuments),
        hit_rate: events.sourceRatio(acc.obtained - acc.without, acc.attempted),
        error_rate: events.sourceRatio(acc.errors, acc.requests),
        problems,
        technical_details: combineSourceDetails(problems),
      };
    })
    .sort(events.comparePdfSources);

  return parseSourceStatistics({
    schema_version: 1,
    range: request.range,
    range_start:
      request.range === "all"
        ? null
        : new Date(Date.parse(asOf) - 30 * 86400000).toISOString(),
    as_of: asOf,
    recorded_since: recordedSince,
    history: "recorded-only",
    pdf: {
      documents: pdfDocuments,
      obtained: pdfObtained,
      not_obtained: pdfNotObtained,
      unknown: pdfUnknown,
      sources: pdfSources,
    },
    metadata: {
      topic_searches: topicSearches,
      lookup_documents: lookupDocuments,
      reference_documents: referenceDocuments,
      sources: metadataSources,
    },
  });
}
