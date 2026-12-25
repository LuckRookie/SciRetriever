import {
  canonicalJsonBytes,
  parseAcquirePdfSelector,
  parseIntakeTaskScope,
  parseLiteratureId,
  parseMetaLiteratureId,
  parseTaskTranslation,
  sha256,
  type AcquirePdfCounts,
  type AcquirePdfSelector,
  type BatchGoal,
  type CompletionTarget,
  type IntakeTaskScope,
  type ParseDocumentCounts,
  type TaskTranslation,
} from "@sciretriever/contracts";
import type { FrozenCompletionTarget } from "../../entry/database-completion.js";
import type {
  ExecutionJob,
  ExecutionPolicySnapshot,
  ExecutionTarget,
} from "../../storage/sqlite/worker.js";
import {
  SELECTION_SELECTOR_MAX_BYTES,
  type CreateExecutionJobInput,
  type ExecutionRepository,
} from "../../storage/execution/repository.js";
import { FREEZING_STALE_MS } from "../../storage/sqlite/errors.js";
import type {
  LiteratureQueryService,
  PdfSelection,
  Position,
} from "../../literature/query.js";

const SELECTION_JOB_SCHEMA_VERSION = 4 as const;
const SELECTION_FREEZE_PAGE_SIZE = 1000;
const MAX_FROZEN_SELECTION_TARGETS = 100_000;

interface InFlightFreeze {
  readonly idempotency_key: string;
  readonly target_kind: string;
  readonly goal: "pdf" | "parser";
  readonly parse_only: boolean;
  readonly translate: string | null;
  readonly selector_ref_bytes: Uint8Array;
  readonly promise: Promise<ExecutionJob>;
}

const inFlightFreezes = new WeakMap<
  ExecutionRepository,
  Map<string, InFlightFreeze>
>();

function inFlightMap(
  repository: ExecutionRepository,
): Map<string, InFlightFreeze> {
  let map = inFlightFreezes.get(repository);
  if (!map) {
    map = new Map();
    inFlightFreezes.set(repository, map);
  }
  return map;
}

interface SelectionFreezeContext {
  readonly repository: ExecutionRepository;
  readonly library: Partial<
    Pick<LiteratureQueryService, "pdfSelection" | "parseSelection">
  >;
  readonly runWrite: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly admissionPolicy: (
    count: number,
    scoped: boolean,
  ) => Promise<{
    readonly policy: ExecutionPolicySnapshot;
    readonly policy_version: string;
  }>;
}

interface CreateSelectionJobInput {
  readonly jobInput: Omit<CreateExecutionJobInput, "selector">;
  readonly jobId: string;
  readonly selector: AcquirePdfSelector;
  readonly goal: "pdf" | "parser";
  readonly parse_only: boolean;
  /** Translate what is parsed, and what already was (spec 9.11). */
  readonly translate?: TaskTranslation | undefined;
}

type SelectionSelectorRef =
  | Extract<AcquirePdfSelector, { kind: "query" }>
  | {
      readonly kind: "literatures";
      readonly count: number;
      readonly ids_sha256: string;
    };

async function buildSelectorRef(
  selector: AcquirePdfSelector,
): Promise<SelectionSelectorRef> {
  if (selector.kind === "query") return selector;
  return {
    kind: "literatures",
    count: selector.literature_ids.length,
    ids_sha256: await sha256(canonicalJsonBytes(selector.literature_ids)),
  };
}

function alignFrozenScopeCounts(
  counts: AcquirePdfCounts | ParseDocumentCounts,
  frozenCount: number,
): AcquirePdfCounts | ParseDocumentCounts {
  if (counts.process === frozenCount) return counts;
  const delta = frozenCount - counts.process;
  const over_limit =
    delta > 0 ? Math.max(0, counts.over_limit - delta) : counts.over_limit;
  if ("skipped_no_pdf" in counts) {
    const matched =
      frozenCount + counts.skipped_no_pdf + counts.skipped_parsed + over_limit;
    return { ...counts, matched, process: frozenCount, over_limit };
  }
  const matched =
    frozenCount +
    counts.skipped_has_pdf +
    counts.skipped_unavailable +
    over_limit;
  return { ...counts, matched, process: frozenCount, over_limit };
}

async function toExecutionTargets(
  jobId: string,
  items: PdfSelection["items"],
  startOrdinal: number,
): Promise<ExecutionTarget[]> {
  const targets: ExecutionTarget[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const ordinal = startOrdinal + i;
    const digest = await sha256(
      canonicalJsonBytes({
        job_id: jobId,
        target: { kind: "literature", literature_id: item.literature_id },
        ordinal,
      }),
    );
    targets.push({
      target_id: `target-${digest.slice(0, 32)}`,
      job_id: jobId,
      ordinal,
      literature_id: item.literature_id,
      version_role: item.version_role,
      stage: "queued",
      disposition: "pending",
      next_eligible_at: null,
    });
  }
  return targets;
}

function buildSelectionHeader(
  goal: "pdf" | "parser",
  parseOnly: boolean,
  selectorRef: SelectionSelectorRef,
  scope: IntakeTaskScope,
  clearExhaustion: boolean,
  translate: TaskTranslation | undefined,
  freezing = false,
) {
  return {
    schema_version: SELECTION_JOB_SCHEMA_VERSION,
    goal,
    ...(parseOnly ? { parse_only: true as const } : {}),
    ...(translate ? { translate } : {}),
    selector_ref: selectorRef,
    scope,
    clear_exhaustion: clearExhaustion,
    ...(freezing ? { freezing: true as const } : {}),
  };
}

async function reuseExistingSelectionJob(
  ctx: SelectionFreezeContext,
  input: CreateSelectionJobInput,
  existing: ExecutionJob | null,
  parsedSelector: AcquirePdfSelector,
  selectorRef: SelectionSelectorRef,
  inWriteLock: boolean,
): Promise<ExecutionJob | null> {
  if (!existing) return null;
  const saved = existing.selector as {
    selector?: unknown;
    selector_ref?: unknown;
    goal?: unknown;
    scope?: IntakeTaskScope;
    parse_only?: boolean;
    freezing?: boolean;
  };
  if (saved.freezing === true) {
    const cutoffMs = Date.now() - FREEZING_STALE_MS;
    const createdMs = Date.parse(existing.created_at);
    if (!Number.isFinite(createdMs) || createdMs > cutoffMs)
      throw new TypeError("execution job is still freezing");
    const olderThan = new Date(cutoffMs).toISOString();
    const aborted = inWriteLock
      ? await ctx.repository.abortFreezingJob(input.jobId, olderThan)
      : await ctx.runWrite(() =>
          ctx.repository.abortFreezingJob(input.jobId, olderThan),
        );
    if (aborted.deleted) return null;
    const latest = await ctx.repository.getJob(input.jobId);
    if (!latest) return null;
    if ((latest.selector as { freezing?: boolean } | null)?.freezing === true)
      throw new TypeError("execution job is still freezing");
    return reuseExistingSelectionJob(
      ctx,
      input,
      latest,
      parsedSelector,
      selectorRef,
      inWriteLock,
    );
  }
  const savedPolicy = await ctx.admissionPolicy(
    saved.scope?.counts.process ?? 0,
    saved.scope !== undefined,
  );
  const selectorMatches =
    saved.selector_ref !== undefined
      ? Buffer.from(canonicalJsonBytes(saved.selector_ref)).equals(
          Buffer.from(canonicalJsonBytes(selectorRef)),
        )
      : Buffer.from(canonicalJsonBytes(saved.selector)).equals(
          Buffer.from(canonicalJsonBytes(parsedSelector)),
        );
  if (
    existing.idempotency_key !== input.jobInput.idempotency_key ||
    existing.target_kind !== input.jobInput.target_kind ||
    existing.policy_version !== savedPolicy.policy_version ||
    saved.goal !== input.goal ||
    Boolean(saved.parse_only) !== input.parse_only ||
    parseTaskTranslation(saved) !==
      (input.translate?.target_language ?? null) ||
    !selectorMatches
  )
    throw new TypeError("execution job idempotency conflict");
  return existing;
}

function normalizeSelectionError(error: unknown): never {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "execution-selector-too-large"
  )
    throw new TypeError("execution selector is too large");
  throw error;
}

export async function createSelectionJob(
  ctx: SelectionFreezeContext,
  input: CreateSelectionJobInput,
): Promise<ExecutionJob> {
  const parsedSelector = parseAcquirePdfSelector(input.selector);
  const selectorRef = await buildSelectorRef(parsedSelector);
  const selectorRefBytes = canonicalJsonBytes(selectorRef);
  const map = inFlightMap(ctx.repository);
  const active = map.get(input.jobId);
  if (active) {
    if (
      active.idempotency_key !== input.jobInput.idempotency_key ||
      active.target_kind !== input.jobInput.target_kind ||
      active.goal !== input.goal ||
      active.parse_only !== input.parse_only ||
      active.translate !== (input.translate?.target_language ?? null) ||
      !Buffer.from(active.selector_ref_bytes).equals(
        Buffer.from(selectorRefBytes),
      )
    )
      throw new TypeError("execution job idempotency conflict");
    return active.promise;
  }
  const release = ctx.repository.trackFreezing(input.jobId);
  const entry: InFlightFreeze = {
    idempotency_key: input.jobInput.idempotency_key,
    target_kind: input.jobInput.target_kind,
    goal: input.goal,
    parse_only: input.parse_only,
    translate: input.translate?.target_language ?? null,
    selector_ref_bytes: selectorRefBytes,
    promise: runCreateSelectionJob(
      ctx,
      input,
      parsedSelector,
      selectorRef,
    ).finally(() => {
      release();
      if (map.get(input.jobId) === entry) map.delete(input.jobId);
    }),
  };
  map.set(input.jobId, entry);
  return entry.promise;
}

async function runCreateSelectionJob(
  ctx: SelectionFreezeContext,
  input: CreateSelectionJobInput,
  parsedSelector: AcquirePdfSelector,
  selectorRef: SelectionSelectorRef,
): Promise<ExecutionJob> {
  const { jobInput, jobId, goal, parse_only, translate } = input;
  const clearExhaustion =
    goal === "pdf" && parsedSelector.kind === "literatures";

  const existing = await ctx.repository.getJob(jobId);
  const reused = await reuseExistingSelectionJob(
    ctx,
    input,
    existing,
    parsedSelector,
    selectorRef,
    false,
  );
  if (reused) return reused;

  const limit = parsedSelector.kind === "query" ? parsedSelector.limit : null;
  if (limit !== null && limit > MAX_FROZEN_SELECTION_TARGETS)
    throw new TypeError("execution selector is too large");

  const readPage = async (after: Position | null, pageSize: number) => {
    try {
      return await (parse_only
        ? ctx.library.parseSelection!(parsedSelector, undefined, {
            after,
            pageSize,
            ...(translate ? { translate: translate.target_language } : {}),
          })
        : ctx.library.pdfSelection!(parsedSelector, undefined, {
            after,
            pageSize,
          }));
    } catch (error) {
      normalizeSelectionError(error);
    }
  };

  const firstSize =
    limit !== null
      ? Math.min(SELECTION_FREEZE_PAGE_SIZE, limit)
      : SELECTION_FREEZE_PAGE_SIZE;
  const first = await readPage(null, firstSize);
  const initialCounts = first.counts;
  let totalFrozen = first.items.length;
  let cursor = first.next_cursor ?? null;
  const hasMore = cursor !== null && (limit === null || totalFrozen < limit);

  const firstScope = parseIntakeTaskScope({
    selector: parsedSelector,
    counts: alignFrozenScopeCounts(initialCounts, totalFrozen),
  });
  const firstHeader = buildSelectionHeader(
    goal,
    parse_only,
    selectorRef,
    firstScope,
    clearExhaustion,
    translate,
    hasMore,
  );
  if (canonicalJsonBytes(firstHeader).byteLength > SELECTION_SELECTOR_MAX_BYTES)
    throw new TypeError("execution selector is invalid");

  const firstTargets = await toExecutionTargets(jobId, first.items, 0);
  const firstPolicy = await ctx.admissionPolicy(totalFrozen, true);
  const created = await ctx.runWrite(async () => {
    const raced = await reuseExistingSelectionJob(
      ctx,
      input,
      await ctx.repository.getJob(jobId),
      parsedSelector,
      selectorRef,
      true,
    );
    if (raced) return { job: raced, reused: true as const };
    const job = await ctx.repository.createJob({
      ...jobInput,
      job_id: jobId,
      selector: firstHeader,
      targets: firstTargets,
      ...firstPolicy,
    });
    return { job, reused: false as const };
  });
  if (created.reused || !hasMore) return created.job;

  try {
    while (cursor !== null && (limit === null || totalFrozen < limit)) {
      const remaining =
        limit !== null
          ? limit - totalFrozen
          : MAX_FROZEN_SELECTION_TARGETS - totalFrozen + 1;
      if (remaining <= 0) break;
      const pageSize = Math.min(SELECTION_FREEZE_PAGE_SIZE, remaining);
      const page = await readPage(cursor, pageSize);
      if (!page.items.length) break;
      if (totalFrozen + page.items.length > MAX_FROZEN_SELECTION_TARGETS)
        throw new TypeError("execution selector is too large");
      const batch = await toExecutionTargets(jobId, page.items, totalFrozen);
      // Release write admission between pages so foreground writes are not blocked (ADR 0065 §6.12).
      await ctx.runWrite(() => ctx.repository.putTargetsPage(jobId, batch));
      totalFrozen += batch.length;
      cursor = page.next_cursor ?? null;
      if (
        limit === null &&
        totalFrozen >= MAX_FROZEN_SELECTION_TARGETS &&
        cursor !== null
      )
        throw new TypeError("execution selector is too large");
    }
    const finalScope = parseIntakeTaskScope({
      selector: parsedSelector,
      counts: alignFrozenScopeCounts(initialCounts, totalFrozen),
    });
    const finalPolicy = await ctx.admissionPolicy(totalFrozen, true);
    return await ctx.runWrite(() =>
      ctx.repository.finalizeFrozenJob(
        jobId,
        buildSelectionHeader(
          goal,
          parse_only,
          selectorRef,
          finalScope,
          clearExhaustion,
          translate,
          false,
        ),
        finalPolicy.policy_version,
        finalPolicy.policy,
      ),
    );
  } catch (error) {
    await ctx
      .runWrite(() => ctx.repository.abortFreezingJob(jobId))
      .catch(() => {});
    throw error;
  }
}

type CompletionSnapshotHeader =
  | { readonly goal: BatchGoal; readonly version: 1 }
  | {
      readonly goal: BatchGoal;
      readonly version: 2;
      readonly frozen_targets: readonly unknown[];
    }
  | {
      readonly goal: BatchGoal;
      readonly version: 4;
      readonly clear_exhaustion: boolean;
    };

export function isCompletionJobSelector(selector: unknown): boolean {
  const s =
    selector && typeof selector === "object" && !Array.isArray(selector)
      ? (selector as Record<string, unknown>)
      : {};
  return (
    s.goal === "pdf" ||
    s.goal === "parser" ||
    s.goal === "draft" ||
    (s.schema_version !== 3 && s.request === undefined)
  );
}

export function decodeCompletionHeader(
  selector: unknown,
  totalTargets: number,
): CompletionSnapshotHeader {
  const source =
    selector && typeof selector === "object" && !Array.isArray(selector)
      ? (selector as Record<string, unknown>)
      : {};
  if (source.goal !== "pdf" && source.goal !== "parser")
    throw new TypeError("execution completion goal is unsupported");
  const goal: BatchGoal =
    source.goal === "pdf" ? "ASSET_READY" : "PARSER_RESULT_READY";
  if (source.schema_version === undefined || source.schema_version === 1)
    return { goal, version: 1 };
  if (source.schema_version === SELECTION_JOB_SCHEMA_VERSION) {
    if (source.freezing === true)
      throw new TypeError("execution job is still freezing");
    if (typeof source.clear_exhaustion !== "boolean")
      throw new TypeError("frozen execution header is invalid");
    return {
      goal,
      version: SELECTION_JOB_SCHEMA_VERSION,
      clear_exhaustion: source.clear_exhaustion,
    };
  }
  if (source.schema_version !== 2)
    throw new TypeError("execution selector version is unsupported");
  if (
    !Array.isArray(source.frozen_targets) ||
    source.frozen_targets.length !== totalTargets
  )
    throw new TypeError("frozen execution targets are invalid");
  return { goal, version: 2, frozen_targets: source.frozen_targets };
}

export function decodeCompletionTarget(
  header: CompletionSnapshotHeader,
  row: ExecutionTarget,
): FrozenCompletionTarget {
  if (header.version === 1 || header.version === SELECTION_JOB_SCHEMA_VERSION) {
    if (!row.literature_id) throw new TypeError("execution target is invalid");
    const id = parseLiteratureId(row.literature_id);
    return {
      target: { kind: "literature", literature_id: id },
      candidates: [id],
      clear_exhaustion:
        header.version === SELECTION_JOB_SCHEMA_VERSION
          ? header.clear_exhaustion
          : false,
    };
  }
  const value = header.frozen_targets[row.ordinal];
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("frozen execution target is invalid");
  const item = value as Record<string, unknown>;
  const raw = item.target as Record<string, unknown>;
  if (
    !raw ||
    typeof raw !== "object" ||
    !Array.isArray(item.candidates) ||
    item.candidates.length === 0 ||
    typeof item.clear_exhaustion !== "boolean"
  )
    throw new TypeError("frozen execution target is invalid");
  const target: CompletionTarget =
    raw.kind === "literature"
      ? {
          kind: "literature",
          literature_id: parseLiteratureId(raw.literature_id),
        }
      : raw.kind === "meta-literature"
        ? {
            kind: "meta-literature",
            meta_literature_id: parseMetaLiteratureId(raw.meta_literature_id),
          }
        : (() => {
            throw new TypeError("frozen execution target is invalid");
          })();
  const candidates = item.candidates.map((id: unknown) =>
    parseLiteratureId(id),
  );
  if (row.literature_id !== candidates[0])
    throw new TypeError(
      "frozen execution target does not match its durable row",
    );
  return { target, candidates, clear_exhaustion: item.clear_exhaustion };
}
