import type { DatabaseSync } from "node:sqlite";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Dynamic = any;

export interface DiscoveryPublication {
  readonly run: {
    readonly discovery_run_id: string;
    readonly kind: "topic" | "citation";
    readonly status:
      | "RUNNING"
      | "COMPLETED"
      | "PARTIAL"
      | "FAILED"
      | "INTERRUPTED";
    readonly started_at: string;
    readonly query?: string;
    readonly year_from?: number | null;
    readonly year_to?: number | null;
    readonly direction?: "references" | "cited-by" | "both";
    readonly max_depth?: number;
    readonly result_limit?: number | null;
    readonly seed_literature_ids?: readonly string[];
  };
  readonly providers: readonly {
    readonly provider_name: string;
    readonly scan_limit: number | null;
  }[];
  readonly source_results: readonly {
    readonly provider_name: string;
    readonly outcome: "EXHAUSTED" | "SCAN_LIMIT_REACHED" | "FAILED";
    readonly failure: {
      readonly code: string;
      readonly reason: string;
      readonly action: string;
      readonly retryable: boolean;
    } | null;
  }[];
  readonly results: readonly { readonly meta_literature_id: string }[];
  readonly topic_causes: readonly {
    readonly meta_literature_id: string;
    readonly metadata_observation_id: string;
    readonly actual_literature_id: string;
  }[];
  readonly citation_causes: readonly {
    readonly meta_literature_id: string;
    readonly source_literature_id: string;
    readonly target_literature_id: string;
    readonly actual_literature_id: string;
    readonly depth: number;
  }[];
}

export type CitationPublicationHeader = {
  readonly run: DiscoveryPublication["run"] & {
    readonly kind: "citation";
    readonly status: "RUNNING";
  };
  readonly providers: DiscoveryPublication["providers"];
};

export type TopicPublicationHeader = {
  readonly run: DiscoveryPublication["run"] & {
    readonly kind: "topic";
    readonly status: "RUNNING";
  };
  readonly providers: DiscoveryPublication["providers"];
};

export type DiscoveryRunEnd = Exclude<
  DiscoveryPublication["run"]["status"],
  "RUNNING"
>;

export type TopicPublicationPart =
  | {
      readonly kind: "start";
      readonly publication: TopicPublicationHeader;
    }
  | {
      readonly kind: "append";
      readonly runId: string;
      readonly cause: DiscoveryPublication["topic_causes"][number];
    }
  | {
      readonly kind: "finish";
      readonly runId: string;
      readonly status: DiscoveryRunEnd;
      readonly sources: DiscoveryPublication["source_results"];
    };

export type CitationPublicationPart =
  | {
      readonly kind: "start";
      readonly publication: CitationPublicationHeader;
      readonly resume: boolean;
    }
  | {
      readonly kind: "append";
      readonly runId: string;
      readonly cause: DiscoveryPublication["citation_causes"][number];
    }
  | {
      readonly kind: "finish";
      readonly runId: string;
      readonly status: DiscoveryRunEnd;
      readonly sources: DiscoveryPublication["source_results"];
    };

export interface DiscoveryRunScope {
  readonly id: string;
  readonly kind: "topic" | "citation";
  finished: boolean;
}

export function isValidDiscoveryPublicationShape(
  value: unknown,
): value is DiscoveryPublication {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const publication = value as Partial<DiscoveryPublication>;
  const run = publication.run;
  return Boolean(
    run &&
      typeof run.discovery_run_id === "string" &&
      run.discovery_run_id.trim() &&
      ["topic", "citation"].includes(run.kind) &&
      ["RUNNING", "COMPLETED", "PARTIAL", "FAILED", "INTERRUPTED"].includes(
        run.status,
      ) &&
      typeof run.started_at === "string" &&
      Array.isArray(publication.providers) &&
      Array.isArray(publication.source_results) &&
      Array.isArray(publication.results) &&
      Array.isArray(publication.topic_causes) &&
      Array.isArray(publication.citation_causes),
  );
}

/**
 * Topic discovery runs stay isolated from readers while `RUNNING` (staged
 * segments in flight or crashed before settlement) or `INTERRUPTED` (cancelled
 * or failed mid-way). Only settled runs (`COMPLETED`, `PARTIAL`, `FAILED`)
 * expose their topic results and causes.
 */
export const VISIBLE_TOPIC_RUN_STATUS_PREDICATE =
  "NOT IN ('RUNNING','INTERRUPTED')";

function isIncompleteTopicRun(kind: unknown, status: unknown): boolean {
  return kind === "topic" && (status === "RUNNING" || status === "INTERRUPTED");
}

/**
 * Return only the discovery run IDs visible to readers, excluding incomplete
 * topic discovery runs (`RUNNING` / `INTERRUPTED`) without altering schema or
 * `library_ordered_members` triggers.
 */
export function visibleDiscoveryRunIds(
  db: DatabaseSync,
  ids: readonly string[],
): string[] {
  if (!ids.length) return [];
  const hidden = new Set(
    db
      .prepare(
        "SELECT discovery_run_id FROM discovery_runs WHERE kind='topic' AND status IN ('RUNNING','INTERRUPTED') AND discovery_run_id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(ids))
      .map((row) => String(row.discovery_run_id)),
  );
  if (!hidden.size) return [...ids];
  return ids.filter((id) => !hidden.has(id));
}

export function visibleTopicCausesSql(
  alias: string,
  extraCondition: string,
): string {
  return `topic_discovery_causes ${alias} JOIN discovery_runs ${alias}_dr ON ${alias}_dr.discovery_run_id=${alias}.discovery_run_id WHERE ${alias}_dr.status ${VISIBLE_TOPIC_RUN_STATUS_PREDICATE} AND ${extraCondition}`;
}

export function readDiscoveryPublication(
  db: DatabaseSync,
  id: Dynamic,
  visibleLiteratureSql: (col: string) => string,
  fail: () => never,
): Dynamic {
  const run = db
    .prepare(
      "SELECT discovery_run_id,kind,status,started_at FROM discovery_runs WHERE discovery_run_id=?",
    )
    .get(id) as Dynamic;
  if (!run) return null;
  const input =
    run.kind === "topic"
      ? db
          .prepare(
            "SELECT query,year_from,year_to FROM topic_discovery_inputs WHERE discovery_run_id=?",
          )
          .get(id)
      : db
          .prepare(
            "SELECT direction,max_depth,result_limit FROM citation_discovery_inputs WHERE discovery_run_id=?",
          )
          .get(id);
  if (!input) fail();
  const seeds =
    run.kind === "citation"
      ? db
          .prepare(
            `SELECT literature_id FROM citation_discovery_seeds WHERE discovery_run_id=? AND ${visibleLiteratureSql("literature_id")} ORDER BY seed_ordinal`,
          )
          .all(id)
          .map((x: Dynamic) => x.literature_id)
      : [];
  const providers = db
    .prepare(
      "SELECT provider_name,scan_limit FROM discovery_run_providers WHERE discovery_run_id=? ORDER BY provider_ordinal",
    )
    .all(id);
  const source_results = db
    .prepare(
      "SELECT provider_name,outcome,failure_code,failure_reason,failure_action,failure_retryable FROM discovery_source_results WHERE discovery_run_id=? ORDER BY provider_name",
    )
    .all(id)
    .map((x: Dynamic) => ({
      provider_name: x.provider_name,
      outcome: x.outcome,
      failure:
        x.failure_code === null
          ? null
          : {
              code: x.failure_code,
              reason: x.failure_reason,
              action: x.failure_action,
              retryable: !!x.failure_retryable,
            },
    }));
  if (isIncompleteTopicRun(run.kind, run.status)) {
    return {
      run: { ...run, ...input },
      providers,
      source_results,
      results: [],
      topic_causes: [],
      citation_causes: [],
    };
  }
  const results = db
    .prepare(
      `SELECT meta_literature_id FROM discovery_results WHERE discovery_run_id=? AND EXISTS(SELECT 1 FROM literatures l WHERE l.meta_literature_id=discovery_results.meta_literature_id AND ${visibleLiteratureSql("l.literature_id")}) ORDER BY meta_literature_id`,
    )
    .all(id);
  const topic_causes = db
    .prepare(
      `SELECT meta_literature_id,metadata_observation_id,actual_literature_id FROM topic_discovery_causes WHERE discovery_run_id=? AND ${visibleLiteratureSql("actual_literature_id")} ORDER BY meta_literature_id,metadata_observation_id`,
    )
    .all(id);
  const citation_causes = db
    .prepare(
      `SELECT meta_literature_id,source_literature_id,target_literature_id,actual_literature_id,depth FROM citation_discovery_causes WHERE discovery_run_id=? AND ${visibleLiteratureSql("source_literature_id")} AND ${visibleLiteratureSql("target_literature_id")} ORDER BY depth,source_literature_id,target_literature_id`,
    )
    .all(id);
  const visibleResults = new Set(
    [...topic_causes, ...citation_causes].map(
      (cause: Dynamic) => cause.meta_literature_id,
    ),
  );
  return {
    run: {
      ...run,
      ...input,
      ...(run.kind === "citation" ? { seed_literature_ids: seeds } : {}),
    },
    providers,
    source_results,
    results: results.filter((result: Dynamic) =>
      visibleResults.has(result.meta_literature_id),
    ),
    topic_causes,
    citation_causes,
  };
}

function putDiscoverySourceResults(
  db: DatabaseSync,
  id: string,
  sources: Dynamic,
) {
  for (const x of sources) {
    const f = x.failure;
    db.prepare(
      "INSERT INTO discovery_source_results(discovery_run_id,provider_name,outcome,failure_code,failure_reason,failure_action,failure_retryable) VALUES(?,?,?,?,?,?,?) ON CONFLICT(discovery_run_id,provider_name) DO NOTHING",
    ).run(
      id,
      x.provider_name,
      x.outcome,
      f?.code ?? null,
      f?.reason ?? null,
      f?.action ?? null,
      f?.retryable === undefined ? null : Number(f.retryable),
    );
  }
}

function putDiscoveryHeader(
  db: DatabaseSync,
  p: Dynamic,
  resumeCitation: boolean,
  fail: () => never,
): string {
  if (
    !p?.run ||
    !Array.isArray(p.providers) ||
    !Array.isArray(p.source_results)
  )
    fail();
  const r = p.run;
  db.prepare(
    "INSERT INTO discovery_runs(discovery_run_id,kind,status,started_at) VALUES(?,?,?,?) ON CONFLICT(discovery_run_id) DO NOTHING",
  ).run(r.discovery_run_id, r.kind, r.status, r.started_at);
  const saved = db
    .prepare(
      "SELECT kind,status,started_at FROM discovery_runs WHERE discovery_run_id=?",
    )
    .get(r.discovery_run_id) as Dynamic;
  const resuming =
    resumeCitation &&
    r.kind === "citation" &&
    saved?.kind === "citation" &&
    saved.started_at === r.started_at &&
    saved.status === "INTERRUPTED";
  if (
    !saved ||
    saved.kind !== r.kind ||
    (saved.status !== r.status && !resuming) ||
    saved.started_at !== r.started_at
  )
    fail();
  if (resuming) {
    db.prepare(
      "UPDATE discovery_runs SET status=? WHERE discovery_run_id=?",
    ).run(r.status, r.discovery_run_id);
    db.prepare(
      "DELETE FROM discovery_source_results WHERE discovery_run_id=?",
    ).run(r.discovery_run_id);
  }
  if (r.kind === "topic") {
    db.prepare(
      "INSERT INTO topic_discovery_inputs(discovery_run_id,kind,query,year_from,year_to) VALUES(?,'topic',?,?,?) ON CONFLICT(discovery_run_id) DO NOTHING",
    ).run(r.discovery_run_id, r.query, r.year_from ?? null, r.year_to ?? null);
  } else if (r.kind === "citation") {
    db.prepare(
      "INSERT INTO citation_discovery_inputs(discovery_run_id,kind,direction,max_depth,result_limit) VALUES(?,'citation',?,?,?) ON CONFLICT(discovery_run_id) DO NOTHING",
    ).run(r.discovery_run_id, r.direction, r.max_depth, r.result_limit);
    for (let i = 0; i < (r.seed_literature_ids || []).length; i++)
      db.prepare(
        "INSERT INTO citation_discovery_seeds(discovery_run_id,seed_ordinal,literature_id) VALUES(?,?,?) ON CONFLICT(discovery_run_id,seed_ordinal) DO NOTHING",
      ).run(r.discovery_run_id, i, r.seed_literature_ids[i]);
  } else fail();
  for (let i = 0; i < p.providers.length; i++) {
    const x = p.providers[i];
    db.prepare(
      "INSERT INTO discovery_run_providers(discovery_run_id,provider_ordinal,provider_name,scan_limit,kind) VALUES(?,?,?,?,?) ON CONFLICT(discovery_run_id,provider_ordinal) DO NOTHING",
    ).run(r.discovery_run_id, i, x.provider_name, x.scan_limit, r.kind);
  }
  putDiscoverySourceResults(db, r.discovery_run_id, p.source_results);
  return r.discovery_run_id;
}

function insertDiscoveryResult(
  db: DatabaseSync,
  runId: string,
  metaId: string,
) {
  db.prepare(
    "INSERT INTO discovery_results(discovery_run_id,meta_literature_id) VALUES(?,?) ON CONFLICT(discovery_run_id,meta_literature_id) DO NOTHING",
  ).run(runId, metaId);
}

function insertTopicCause(db: DatabaseSync, runId: string, cause: Dynamic) {
  db.prepare(
    "INSERT INTO topic_discovery_causes(discovery_run_id,meta_literature_id,metadata_observation_id,actual_literature_id) VALUES(?,?,?,?) ON CONFLICT(discovery_run_id,meta_literature_id,metadata_observation_id) DO NOTHING",
  ).run(
    runId,
    cause.meta_literature_id,
    cause.metadata_observation_id,
    cause.actual_literature_id,
  );
}

function insertCitationCause(db: DatabaseSync, runId: string, cause: Dynamic) {
  db.prepare(
    "INSERT INTO citation_discovery_causes(discovery_run_id,meta_literature_id,source_literature_id,target_literature_id,actual_literature_id,depth) VALUES(?,?,?,?,?,?) ON CONFLICT(discovery_run_id,source_literature_id,target_literature_id,depth) DO NOTHING",
  ).run(
    runId,
    cause.meta_literature_id,
    cause.source_literature_id,
    cause.target_literature_id,
    cause.actual_literature_id,
    cause.depth,
  );
}

export function writeFullDiscoveryPublication(
  db: DatabaseSync,
  p: Dynamic,
  resumeCitation: boolean,
  deps: {
    validateDiscoveryCauses: (ids: readonly string[]) => void;
    visibleLiteratureSql: (col: string) => string;
    fail: () => never;
  },
): Dynamic {
  if (
    !p ||
    !Array.isArray(p.results) ||
    !Array.isArray(p.topic_causes) ||
    !Array.isArray(p.citation_causes)
  )
    deps.fail();
  const id = putDiscoveryHeader(db, p, resumeCitation, deps.fail);
  for (const x of p.results)
    insertDiscoveryResult(db, id, x.meta_literature_id);
  for (const x of p.topic_causes) insertTopicCause(db, id, x);
  for (const x of p.citation_causes) insertCitationCause(db, id, x);
  deps.validateDiscoveryCauses([id]);
  return readDiscoveryPublication(db, id, deps.visibleLiteratureSql, deps.fail);
}

export function writeSegmentedDiscoveryPublication(
  db: DatabaseSync,
  scope: { discoveryRun?: DiscoveryRunScope } | undefined,
  kind: "topic" | "citation",
  part: TopicPublicationPart | CitationPublicationPart,
  fail: () => never,
): unknown {
  if (!scope) fail();
  if (part.kind === "start") {
    const { run } = part.publication;
    const resume = "resume" in part ? part.resume : false;
    if (scope.discoveryRun || run.kind !== kind || run.status !== "RUNNING")
      fail();
    const existing = db
      .prepare("SELECT status FROM discovery_runs WHERE discovery_run_id=?")
      .get(run.discovery_run_id) as { status?: string } | undefined;
    if (existing && !resume) fail();
    const id = putDiscoveryHeader(
      db,
      { ...part.publication, source_results: [] },
      resume,
      fail,
    );
    scope.discoveryRun = { id, kind, finished: false };
    return existing?.status ?? null;
  }
  const id = part.runId;
  if (!scope.discoveryRun) {
    if (
      !db
        .prepare(
          "SELECT 1 FROM discovery_runs WHERE discovery_run_id=? AND kind=? AND status='RUNNING'",
        )
        .get(id, kind)
    )
      fail();
    scope.discoveryRun = { id, kind, finished: false };
  }
  if (
    scope.discoveryRun.id !== id ||
    scope.discoveryRun.kind !== kind ||
    scope.discoveryRun.finished
  )
    fail();
  if (part.kind === "append") {
    insertDiscoveryResult(db, id, part.cause.meta_literature_id);
    if (kind === "topic") insertTopicCause(db, id, part.cause);
    else insertCitationCause(db, id, part.cause);
  } else {
    if (
      !Array.isArray(part.sources) ||
      !["COMPLETED", "PARTIAL", "FAILED", "INTERRUPTED"].includes(part.status)
    )
      fail();
    putDiscoverySourceResults(db, id, part.sources);
    db.prepare(
      "UPDATE discovery_runs SET status=? WHERE discovery_run_id=?",
    ).run(part.status, id);
    scope.discoveryRun.finished = true;
  }
  return true;
}
