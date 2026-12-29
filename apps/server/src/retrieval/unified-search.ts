import {
  parseUnifiedSearchRequest,
  parseUnifiedSearchResponse,
  UNIFIED_SEARCH_FUSION_CAP,
  UNIFIED_SEARCH_SCORE_RULE,
  type UnifiedSearchBranchSummary,
  type UnifiedSearchGap,
  type UnifiedSearchHit,
  type UnifiedSearchKind,
  type UnifiedSearchRequest,
  type UnifiedSearchResponse,
} from "@sciretriever/contracts";
import { createHash, randomUUID } from "node:crypto";
import { queryTerms } from "../literature/query.js";
import {
  queryWords,
  wordMatches,
  type QueryWord,
} from "../literature/query-words.js";
import type { PdfTextReader } from "../proofread/pdf-text.js";
import type {
  RankedUnifiedRef,
  UnifiedSearchLimits,
  UnifiedSearchPlanResult,
  UnifiedSearchQueryInput,
} from "../storage/sqlite/unified-search-engine.js";
import type { PdfPageFound } from "../storage/sqlite/pdf-text-search.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import type { HydratedUnifiedHit } from "../storage/sqlite/unified-search-hydrate.js";
import { OpenSearches, UnifiedSearchError } from "./model.js";
import { SearchEvidenceService } from "./search-evidence.js";
import {
  fewAtATime,
  PassageRanking,
  PassageReader,
  readableExcerpt,
  type PassageSources,
} from "./unified-search-passages.js";

interface UnifiedSearchRepository
  extends Pick<
    SqliteWorker,
    "bestPdfPages" | "documentVersion" | "searchEvidence"
  > {
  unifiedSearchPlan(
    input: UnifiedSearchQueryInput,
    signal?: AbortSignal,
  ): Promise<UnifiedSearchPlanResult>;
  unifiedSearchHydrate(
    input: {
      readonly refs: readonly RankedUnifiedRef[];
      readonly terms: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<readonly HydratedUnifiedHit[]>;
}

interface UnifiedCursorPayload {
  /** 2: `base_rank` counts the hits returned so far. */
  readonly v: 2;
  readonly mode: "fused" | "single-branch";
  readonly fingerprint: string;
  readonly cache_id: string;
  readonly offset: number;
  readonly base_rank: number;
  readonly window_before_rowid: string | null;
  readonly window_offset: number;
  readonly snapshot_tokens: {
    readonly retrieval_generation: string | null;
    readonly processor_watermark: number;
  };
}

interface SearchPlan extends UnifiedSearchPlanResult {
  readonly ranking: PassageRanking;
}

interface CachedRanking {
  readonly fingerprint: string;
  readonly windowBeforeRowid: string | null;
  readonly windowOffset: number;
  readonly plan: SearchPlan;
  readonly expiresAt: number;
}

const CACHE_MAX_ENTRIES = 64;
const CACHE_TTL_MS = 5 * 60 * 1000;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function requestFingerprint(request: UnifiedSearchRequest): string {
  return digest(
    JSON.stringify({
      query: request.query,
      kinds: request.kinds,
      scope: request.scope,
    }),
  );
}

function encodeCursor(payload: UnifiedCursorPayload): string {
  const serialized = JSON.stringify(payload);
  return Buffer.from(
    JSON.stringify({ payload: serialized, checksum: digest(serialized) }),
  ).toString("base64url");
}

function decodeCursor(
  raw: string,
  expectedFingerprint: string,
  singleBranch: boolean,
): UnifiedCursorPayload {
  try {
    const envelope = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as { payload?: unknown; checksum?: unknown };
    if (
      !envelope ||
      typeof envelope !== "object" ||
      typeof envelope.payload !== "string" ||
      typeof envelope.checksum !== "string" ||
      digest(envelope.payload) !== envelope.checksum
    ) {
      throw new Error();
    }
    const parsed = JSON.parse(
      envelope.payload,
    ) as Partial<UnifiedCursorPayload>;
    if (
      parsed.v !== 2 ||
      (parsed.mode !== "fused" && parsed.mode !== "single-branch") ||
      (parsed.mode === "single-branch" && !singleBranch) ||
      parsed.fingerprint !== expectedFingerprint ||
      typeof parsed.cache_id !== "string" ||
      (parsed.window_before_rowid === null &&
        parsed.window_offset === 0 &&
        !parsed.cache_id.length) ||
      typeof parsed.offset !== "number" ||
      !Number.isSafeInteger(parsed.offset) ||
      parsed.offset < 0 ||
      typeof parsed.base_rank !== "number" ||
      !Number.isSafeInteger(parsed.base_rank) ||
      parsed.base_rank < 0 ||
      (parsed.window_before_rowid !== null &&
        (typeof parsed.window_before_rowid !== "string" ||
          !/^-?\d+$/u.test(parsed.window_before_rowid))) ||
      typeof parsed.window_offset !== "number" ||
      !Number.isSafeInteger(parsed.window_offset) ||
      parsed.window_offset < 0 ||
      (parsed.window_offset > 0 && !singleBranch) ||
      !parsed.snapshot_tokens ||
      typeof parsed.snapshot_tokens !== "object" ||
      (parsed.snapshot_tokens.retrieval_generation !== null &&
        typeof parsed.snapshot_tokens.retrieval_generation !== "string") ||
      typeof parsed.snapshot_tokens.processor_watermark !== "number" ||
      !Number.isSafeInteger(parsed.snapshot_tokens.processor_watermark)
    ) {
      throw new Error();
    }
    return parsed as UnifiedCursorPayload;
  } catch {
    throw new UnifiedSearchError("unified-search-cursor-invalid");
  }
}

function deriveCoverage(
  gaps: readonly UnifiedSearchGap[],
  branchSummary: Readonly<
    Partial<Record<UnifiedSearchKind, UnifiedSearchBranchSummary>>
  >,
  fusionCapped: boolean,
): UnifiedSearchResponse["coverage"] {
  if (
    gaps.some(
      (g) =>
        g.code === "passage-index-stale" || g.code === "result-index-stale",
    )
  ) {
    return "index-stale";
  }
  if (
    gaps.length > 0 ||
    fusionCapped ||
    Object.values(branchSummary).some((s) => s?.window_truncated || s?.capped)
  ) {
    return "partial";
  }
  return "complete";
}

export class UnifiedSearchService {
  private readonly cache = new Map<string, CachedRanking>();
  private readonly searches = new OpenSearches();
  readonly evidence: SearchEvidenceService;

  constructor(
    private readonly repository: UnifiedSearchRepository,
    private readonly sources: PassageSources,
    pdfs: Pick<PdfTextReader, "read">,
    private readonly options?: { readonly limits?: UnifiedSearchLimits },
  ) {
    this.evidence = new SearchEvidenceService(
      repository,
      sources,
      pdfs,
      this.searches,
    );
  }

  async close(): Promise<void> {
    await this.searches.close();
    this.cache.clear();
  }

  /** Test hook to deterministically simulate cache eviction or server restart. */
  clearCache(): void {
    this.cache.clear();
  }

  private getCached(
    cacheId: string,
    fingerprint: string,
    windowBeforeRowid: string | null,
    windowOffset: number,
  ): SearchPlan | null {
    if (!cacheId) return null;
    const entry = this.cache.get(cacheId);
    if (!entry) return null;
    if (
      entry.expiresAt <= Date.now() ||
      entry.fingerprint !== fingerprint ||
      entry.windowBeforeRowid !== windowBeforeRowid ||
      entry.windowOffset !== windowOffset
    ) {
      this.cache.delete(cacheId);
      return null;
    }
    // Refresh LRU recency.
    this.cache.delete(cacheId);
    this.cache.set(cacheId, entry);
    return entry.plan;
  }

  private putCached(
    fingerprint: string,
    windowBeforeRowid: string | null,
    windowOffset: number,
    plan: SearchPlan,
  ): string {
    const now = Date.now();
    for (const [k, v] of this.cache) {
      if (v.expiresAt <= now) this.cache.delete(k);
    }
    while (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    const cacheId = randomUUID();
    this.cache.set(cacheId, {
      fingerprint,
      windowBeforeRowid,
      windowOffset,
      plan,
      expiresAt: now + CACHE_TTL_MS,
    });
    return cacheId;
  }

  /** Pages of the library's PDFs that are not parsed, by the words as they are typed. */
  pdfPages(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<readonly PdfPageFound[]> {
    const words = wordMatches(queryWords(query, true)).join(" AND ");
    return this.searches.run(
      () => this.repository.bestPdfPages(words, limit, signal),
      signal,
    );
  }

  /** `asTyped` does not take the singular and the plural for one word. */
  search(
    value: unknown,
    signal?: AbortSignal,
    asTyped = false,
  ): Promise<UnifiedSearchResponse> {
    const request = parseUnifiedSearchRequest(value);
    const words = queryWords(request.query, asTyped);
    return this.searches.run(() => this.run(request, words, signal), signal);
  }

  /** Hits that are gone or cannot be read are made up for from later ranks. */
  private async readPage(
    request: UnifiedSearchRequest,
    { ranked, ranking }: SearchPlan,
    offset: number,
    baseRank: number,
    words: readonly QueryWord[],
    signal?: AbortSignal,
  ) {
    const terms = queryTerms(request.query);
    const passages = new PassageReader(
      this.repository,
      this.sources,
      words,
      signal,
    );
    const items: UnifiedSearchHit[] = [];
    const unreadable = new Set<string>();
    let nextOffset = offset;
    while (items.length < request.limit && nextOffset < ranked.length) {
      const refs = await ranking.page(
        nextOffset,
        request.limit - items.length,
        this.sources.annotations,
      );
      if (signal?.aborted)
        throw new UnifiedSearchError("unified-search-cancelled");
      nextOffset += refs.length;
      const located = await this.repository.unifiedSearchHydrate(
        { refs, terms },
        signal,
      );
      const read = await fewAtATime(located, async (hit) =>
        hit.kind !== "passage"
          ? { ...hit, snippet: readableExcerpt(hit.snippet, words).snippet }
          : passages.read(hit).catch(() => {
              unreadable.add(hit.literature_id);
              return null;
            }),
      );
      if (signal?.aborted)
        throw new UnifiedSearchError("unified-search-cancelled");
      for (const hit of read)
        if (hit) items.push({ ...hit, rank: baseRank + items.length + 1 });
    }
    return { items, nextOffset, unreadable };
  }

  private async run(
    request: UnifiedSearchRequest,
    words: readonly QueryWord[],
    signal?: AbortSignal,
  ): Promise<UnifiedSearchResponse> {
    const singleBranch = request.kinds.length === 1;
    const ftsQuery = wordMatches(words).join(" AND ");
    // A build that reads the words in other ways ranks other papers.
    const fingerprint = requestFingerprint({ ...request, query: ftsQuery });
    const cursor = request.cursor
      ? decodeCursor(request.cursor, fingerprint, singleBranch)
      : null;
    const offset = cursor?.offset ?? 0;
    const baseRank = cursor?.base_rank ?? 0;
    const windowBeforeRowid = cursor?.window_before_rowid ?? null;
    const windowOffset = cursor?.window_offset ?? 0;
    const terms = queryTerms(request.query);
    const resultFtsQuery = wordMatches(words, true).join(" AND ");

    let cacheId = cursor?.cache_id ?? "";
    let plan = cursor
      ? this.getCached(
          cursor.cache_id,
          fingerprint,
          windowBeforeRowid,
          windowOffset,
        )
      : null;

    if (!plan) {
      const found = await this.repository.unifiedSearchPlan(
        {
          request,
          ftsQuery,
          resultFtsQuery,
          terms,
          windowBeforeRowid,
          windowOffset,
          ...(this.options?.limits ? { limits: this.options.limits } : {}),
        },
        signal,
      );
      plan = { ...found, ranking: new PassageRanking(found) };
      if (
        cursor &&
        (plan.snapshot_tokens.retrieval_generation !==
          cursor.snapshot_tokens.retrieval_generation ||
          plan.snapshot_tokens.processor_watermark !==
            cursor.snapshot_tokens.processor_watermark)
      ) {
        throw new UnifiedSearchError("unified-search-cursor-invalid");
      }
      cacheId = this.putCached(
        fingerprint,
        windowBeforeRowid,
        windowOffset,
        plan,
      );
    }

    if (signal?.aborted) {
      throw new UnifiedSearchError("unified-search-cancelled");
    }

    const { items, nextOffset, unreadable } = await this.readPage(
      request,
      plan,
      offset,
      baseRank,
      words,
      signal,
    );
    const gaps: UnifiedSearchGap[] = [
      ...plan.gaps,
      ...[...unreadable].map((literature_id) => ({
        code: "passage-source-unavailable",
        literature_id,
      })),
    ];
    const nextBaseRank = baseRank + items.length;
    let nextCursor: string | null = null;
    if (nextOffset < plan.ranked.length) {
      const nextMode: "fused" | "single-branch" =
        singleBranch && nextBaseRank >= UNIFIED_SEARCH_FUSION_CAP
          ? "single-branch"
          : "fused";
      nextCursor = encodeCursor({
        v: 2,
        mode: nextMode,
        fingerprint,
        cache_id: cacheId,
        offset: nextOffset,
        base_rank: nextBaseRank,
        window_before_rowid: windowBeforeRowid,
        window_offset: windowOffset,
        snapshot_tokens: plan.snapshot_tokens,
      });
    } else if (singleBranch && request.kinds[0] === "bibliography") {
      if (plan.bibliography_has_more_in_window && plan.ranked.length > 0) {
        nextCursor = encodeCursor({
          v: 2,
          mode: "single-branch",
          fingerprint,
          cache_id: "",
          offset: 0,
          base_rank: nextBaseRank,
          window_before_rowid: windowBeforeRowid,
          window_offset: windowOffset + plan.ranked.length,
          snapshot_tokens: plan.snapshot_tokens,
        });
      } else if (plan.bibliography_oldest_rowid !== null) {
        nextCursor = encodeCursor({
          v: 2,
          mode: "single-branch",
          fingerprint,
          cache_id: "",
          offset: 0,
          base_rank: nextBaseRank,
          window_before_rowid: plan.bibliography_oldest_rowid,
          window_offset: 0,
          snapshot_tokens: plan.snapshot_tokens,
        });
      }
    }

    const response: UnifiedSearchResponse = {
      score_rule: UNIFIED_SEARCH_SCORE_RULE,
      items,
      branch_summary: plan.branch_summary,
      fusion_capped: plan.fusion_capped,
      coverage: deriveCoverage(gaps, plan.branch_summary, plan.fusion_capped),
      gaps,
      next_cursor: nextCursor,
    };
    return parseUnifiedSearchResponse(response);
  }
}
