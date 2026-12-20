import {
  ContractValidationError,
  parseAssetId,
  parseEvidenceRef,
  parseLiteratureId,
  type EvidenceRef,
} from "./index.js";
import {
  processorExact,
  processorHash,
  processorText,
  type ProcessorJson,
} from "./processors.js";
import { exactRecord, type ExactRecordIssue } from "./exact-keys.js";
import {
  DEFAULT_CONTEXT_BUDGET,
  parseMaterialContextBundle,
  parseMaterialContextRequest,
  RELEVANCE_RESULT_LIMIT,
  type MaterialContextBundle,
  type MaterialContextItem,
  type MaterialContextRequest,
} from "./retrieval-context.js";

/**
 * Current corrected source and processor-result retrieval.
 * Requests accept `schema_version: 4` (current) or `3` (transitional compatibility for v3 callers);
 * responses always emit `schema_version: 4`. Legacy v2 artifact requests are rejected.
 */
export interface KnowledgeContextRequest {
  readonly schema_version: 3 | 4;
  readonly query: string;
  readonly scope: MaterialContextRequest["scope"];
  readonly kinds: readonly ("metadata" | "document" | "knowledge")[];
  readonly versions: MaterialContextRequest["versions"];
  readonly budget: MaterialContextRequest["budget"];
  readonly continuation: string | null;
}
function fail(issues: readonly ExactRecordIssue[] = []): never {
  throw new ContractValidationError(
    issues.map((i) => i.path),
    issues,
  );
}
function failField(path: string, reason: string): never {
  fail([{ path, reason }]);
}
export function materialContextRequest(
  request: KnowledgeContextRequest,
  continuation: string | null = null,
): MaterialContextRequest {
  const kinds = request.kinds.filter(
    (k): k is "metadata" | "document" => k !== "knowledge",
  );
  return parseMaterialContextRequest({
    query: request.query,
    scope: request.scope,
    kinds: kinds.length ? kinds : ["metadata"],
    versions: request.versions,
    budget: request.budget,
    continuation,
  });
}
export function parseKnowledgeContextRequest(
  value: unknown,
): KnowledgeContextRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    failField("$", "must be an object");
  const r = exactRecord(
    {
      schema_version: 4,
      scope: { kind: "library", collection_scope: "collected" },
      kinds: ["document", "metadata", "knowledge"],
      versions: { kind: "default" },
      budget: DEFAULT_CONTEXT_BUDGET,
      continuation: null,
      ...(value as Record<string, unknown>),
    },
    [
      "schema_version",
      "query",
      "scope",
      "kinds",
      "versions",
      "budget",
      "continuation",
    ],
    (issues) => fail(issues ?? []),
  );
  if (r.schema_version !== 3 && r.schema_version !== 4)
    failField("schema_version", "must be 3 or 4");
  if (
    !Array.isArray(r.kinds) ||
    !r.kinds.length ||
    r.kinds.length > 3 ||
    new Set(r.kinds).size !== r.kinds.length ||
    r.kinds.some(
      (k) => !["metadata", "document", "knowledge"].includes(String(k)),
    )
  )
    failField(
      "kinds",
      "must be a unique non-empty subset of ['document', 'metadata', 'knowledge']",
    );
  const base = parseMaterialContextRequest({
    query: r.query,
    scope: r.scope,
    kinds: ["metadata"],
    versions: r.versions,
    budget: r.budget,
    continuation: null,
  });
  if (
    r.continuation !== null &&
    (typeof r.continuation !== "string" ||
      r.continuation.length > 4096 ||
      !/^[A-Za-z0-9_-]+$/.test(r.continuation))
  )
    failField("continuation", "must be a valid continuation token or null");
  return {
    ...base,
    schema_version: r.schema_version,
    kinds: r.kinds as KnowledgeContextRequest["kinds"],
    continuation: r.continuation as string | null,
  };
}

/**
 * Source document text quality level that a generated processor result depended on:
 * - `"proofread"`: all input documents are proofread (document schema v2).
 * - `"draft"`: all input documents are unproofread draft text (document schema v3).
 * - `"mixed"`: derived from both proofread and draft input documents.
 * - `null`: did not depend on parsed document text (e.g. description-only or raw material).
 */
export type KnowledgeContextResultTextLevel =
  | "draft"
  | "proofread"
  | "mixed"
  | null;

/**
 * Coverage summary of the underlying processor result (distinct from the bundle's retrieval coverage).
 */
export interface KnowledgeContextResultCoverage {
  /** Overall input coverage status recorded by the processor result. */
  readonly status: "complete" | "partial" | "none";
  /** Granularity of the processor run: single `"literature"` or multi-paper `"snapshot"`. */
  readonly scope: "literature" | "snapshot";
  /** Number of inputs with `"complete"` or `"partial"` coverage. */
  readonly covered_inputs: number;
  /** Total number of inputs in the processor result coverage list. */
  readonly total_inputs: number;
}

/**
 * One structured field entry from a record-based processor hit.
 * Consumers should render fields directly rather than stringifying raw JSON, and display `null` as missing (e.g. "缺").
 */
export interface KnowledgeContextResultField {
  /** Field key from the structured processor record payload (e.g. `"answer"`, `"method"`). */
  readonly key: string;
  /** Human-readable field label from the record schema `title`, if declared; otherwise `null`. */
  readonly label: string | null;
  /** Structured JSON value for the field; `null` explicitly preserves an absent value. */
  readonly value: ProcessorJson;
  /** Processor-recorded missing reason for this field when absent, or `null`. */
  readonly missing_reason: string | null;
}

/**
 * A verified processor-result hit in a knowledge context bundle (v4).
 */
export interface GeneratedKnowledgeContextItem {
  readonly kind: "generated-result";
  /** Fixed content-addressed anchor to the stored result; `record_id` is a machine locator, not user-facing text. */
  readonly reference: {
    readonly kind: "result";
    readonly result_id: string;
    readonly content_sha256: string;
    readonly record_id: string | null;
  };
  readonly processor_id: string;
  readonly source_literature_ids: readonly string[];
  /** Freshness against current catalog facts and processor method. `"current"` hits always sort before `"stale"`. */
  readonly freshness: "current" | "stale";
  /** Distinct stale reason kinds (e.g. `"content-version-changed"`, `"method-changed"`); empty when `"current"`. */
  readonly freshness_reasons: readonly string[];
  /** Text level of source documents the result read (`"proofread"`, `"draft"`, `"mixed"`, or `null`). */
  readonly text_level: KnowledgeContextResultTextLevel;
  /** Completeness and scope summary of the underlying processor result. */
  readonly result_coverage: KnowledgeContextResultCoverage;
  /** Structured field values for record hits (`null` preserved); empty for report hits or `"context-too-large"`. */
  readonly fields: readonly KnowledgeContextResultField[];
  /** Human-readable display text (never raw `JSON.stringify` of structured records or internal `r0` IDs); empty on `"context-too-large"`. */
  readonly text: string;
  readonly evidence: readonly EvidenceRef[];
  readonly rank: number;
  readonly score: number;
  readonly gap: "context-too-large" | "evidence-limit" | null;
}
export type KnowledgeContextItem =
  | MaterialContextItem
  | GeneratedKnowledgeContextItem;
export interface KnowledgeContextBundle {
  readonly schema_version: 4;
  readonly score_rule: "sources-then-current-results-v1";
  readonly items: readonly KnowledgeContextItem[];
  /** Relevance window of the material branch, when that branch was capped. */
  readonly relevance_limit?: typeof RELEVANCE_RESULT_LIMIT;
  readonly coverage: MaterialContextBundle["coverage"];
  /**
   * Bounded retrieval gaps (up to 32 entries). Result-branch gap codes include:
   * - `"result-index-unverified"`: upgrade reconciliation sentinel is still pending background
   *   verification; hits are returned via O(1) short read without running a full scan, and
   *   bundle `coverage` is `"partial"` (or `"index-stale"` when the material branch is stale)
   *   rather than `"complete"`.
   * - `"result-index-stale"`: processor projections are known dirty or unreadable.
   * - `"result-index-unavailable"`: processor result index is unavailable.
   * - `"result-source-missing"` / `"result-source-corrupt"`: individual result artifact missing or corrupted.
   */
  readonly gaps: readonly {
    readonly code: string;
    readonly literature_id: string | null;
  }[];
  readonly usage: MaterialContextBundle["usage"];
  readonly truncated: boolean;
  readonly continuation: string | null;
}

function parseFieldJson(value: unknown, depth = 0): ProcessorJson {
  if (depth > 16) fail();
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail();
    return value;
  }
  if (typeof value === "string") return processorText(value, 65536, true);
  if (Array.isArray(value)) {
    if (value.length > 256) fail();
    return value.map((entry) => parseFieldJson(entry, depth + 1));
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) fail();
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 128) fail();
    const out: Record<string, ProcessorJson> = {};
    for (const [k, v] of entries) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") fail();
      out[processorText(k, 256)] = parseFieldJson(v, depth + 1);
    }
    return out;
  }
  fail();
}

function parseResultCoverage(value: unknown): KnowledgeContextResultCoverage {
  const c = processorExact(value, [
    "status",
    "scope",
    "covered_inputs",
    "total_inputs",
  ]);
  if (
    !["complete", "partial", "none"].includes(String(c.status)) ||
    !["literature", "snapshot"].includes(String(c.scope)) ||
    typeof c.covered_inputs !== "number" ||
    typeof c.total_inputs !== "number" ||
    !Number.isSafeInteger(c.covered_inputs) ||
    !Number.isSafeInteger(c.total_inputs) ||
    c.covered_inputs < 0 ||
    c.total_inputs < 0 ||
    c.covered_inputs > c.total_inputs ||
    (c.status === "complete" && c.covered_inputs !== c.total_inputs) ||
    (c.status === "none" && c.covered_inputs !== 0)
  )
    fail();
  return {
    status: c.status as KnowledgeContextResultCoverage["status"],
    scope: c.scope as KnowledgeContextResultCoverage["scope"],
    covered_inputs: c.covered_inputs,
    total_inputs: c.total_inputs,
  };
}

function parseResultFields(value: unknown): KnowledgeContextResultField[] {
  if (!Array.isArray(value) || value.length > 128) fail();
  return value.map((raw) => {
    const f = processorExact(raw, ["key", "label", "value", "missing_reason"]);
    return {
      key: processorText(f.key, 256),
      label: f.label === null ? null : processorText(f.label, 256),
      value: parseFieldJson(f.value),
      missing_reason:
        f.missing_reason === null ? null : processorText(f.missing_reason, 256),
    };
  });
}

function parseGeneratedItem(
  raw: unknown,
  index: number,
  request: KnowledgeContextRequest,
): GeneratedKnowledgeContextItem {
  if (!request.kinds.includes("knowledge")) fail();
  const item = processorExact(raw, [
      "kind",
      "reference",
      "processor_id",
      "source_literature_ids",
      "freshness",
      "freshness_reasons",
      "text_level",
      "result_coverage",
      "fields",
      "text",
      "evidence",
      "rank",
      "score",
      "gap",
    ]),
    ref = processorExact(item.reference, [
      "kind",
      "result_id",
      "content_sha256",
      "record_id",
    ]);
  if (
    ref.kind !== "result" ||
    !Array.isArray(item.source_literature_ids) ||
    item.source_literature_ids.length > 10000 ||
    (item.freshness !== "current" && item.freshness !== "stale") ||
    !Array.isArray(item.freshness_reasons) ||
    item.freshness_reasons.length > 16 ||
    ![null, "draft", "proofread", "mixed"].includes(item.text_level as null) ||
    !Array.isArray(item.evidence) ||
    item.evidence.length > 32 ||
    item.rank !== index + 1 ||
    !Number.isFinite(item.score) ||
    ![null, "context-too-large", "evidence-limit"].includes(item.gap as null)
  )
    fail();
  const freshnessReasons = item.freshness_reasons.map((reason) =>
    processorText(reason, 128),
  );
  if (
    new Set(freshnessReasons).size !== freshnessReasons.length ||
    (item.freshness === "current" && freshnessReasons.length > 0) ||
    (item.freshness === "stale" && freshnessReasons.length === 0)
  )
    fail();
  const ids = item.source_literature_ids.map((v) =>
    String(parseLiteratureId(v)),
  );
  if (
    new Set(ids).size !== ids.length ||
    (request.scope.kind === "literatures" &&
      !ids.some(
        (id) =>
          request.scope.kind === "literatures" &&
          request.scope.literature_ids.includes(id),
      ))
  )
    fail();
  const fields = parseResultFields(item.fields);
  const text = processorText(item.text, request.budget.max_bytes, true);
  if (item.gap === "context-too-large" && (text !== "" || fields.length > 0))
    fail();
  return {
    kind: "generated-result",
    reference: {
      kind: "result",
      result_id: String(parseAssetId(ref.result_id)),
      content_sha256: processorHash(ref.content_sha256),
      record_id:
        ref.record_id === null ? null : processorText(ref.record_id, 256),
    },
    processor_id: processorText(item.processor_id, 128),
    source_literature_ids: ids,
    freshness: item.freshness,
    freshness_reasons: freshnessReasons,
    text_level: item.text_level as KnowledgeContextResultTextLevel,
    result_coverage: parseResultCoverage(item.result_coverage),
    fields,
    text,
    evidence: item.evidence.map(parseEvidenceRef),
    rank: index + 1,
    score: Number(item.score),
    gap: item.gap as GeneratedKnowledgeContextItem["gap"],
  };
}

export function parseKnowledgeContextBundle(
  value: unknown,
  request: KnowledgeContextRequest,
): KnowledgeContextBundle {
  const r = processorExact(value, [
    "schema_version",
    "score_rule",
    "items",
    "coverage",
    "gaps",
    "usage",
    "truncated",
    "continuation",
    ...(value &&
    typeof value === "object" &&
    Object.hasOwn(value, "relevance_limit")
      ? ["relevance_limit"]
      : []),
  ]);
  if (
    r.schema_version !== 4 ||
    (Object.hasOwn(r, "relevance_limit") &&
      (r.relevance_limit !== RELEVANCE_RESULT_LIMIT ||
        request.kinds.every((kind) => kind === "knowledge"))) ||
    r.score_rule !== "sources-then-current-results-v1" ||
    !Array.isArray(r.items) ||
    r.items.length > request.budget.max_items ||
    ![
      "complete",
      "partial",
      "index-unavailable",
      "index-corrupt",
      "index-stale",
    ].includes(String(r.coverage)) ||
    typeof r.truncated !== "boolean" ||
    !Array.isArray(r.gaps) ||
    r.gaps.length > 32
  )
    fail();
  let sawStaleResult = false;
  const items = r.items.map((raw, index): KnowledgeContextItem => {
    if (raw && typeof raw === "object" && raw.kind === "generated-result") {
      const parsed = parseGeneratedItem(raw, index, request);
      if (parsed.freshness === "stale") sawStaleResult = true;
      else if (sawStaleResult) fail();
      return parsed;
    }
    const single = {
      score_rule: "weighted-term-frequency-v1",
      items: [{ ...raw, rank: 1 }],
      coverage: "complete",
      generation_id: null,
      source_revision: null,
      gaps: [],
      usage: { items: 1, bytes: 0, tokens: null, tokenizer: null },
      truncated: false,
      continuation: null,
    };
    // The source validator checks identity, fixed hashes, evidence and requested scope.
    let bytes = 0;
    for (let i = 0; i < 10; i++) {
      single.usage.bytes = bytes;
      const next = new TextEncoder().encode(JSON.stringify(single)).length;
      if (next === bytes) break;
      bytes = next;
    }
    const parsed = parseMaterialContextBundle(single, {
      ...materialContextRequest(request),
      budget: {
        max_items: request.budget.max_items,
        max_bytes: Math.max(4096, request.budget.max_bytes),
        token_limit: null,
      },
    }).items[0]!;
    if (raw.rank !== index + 1) fail();
    return { ...parsed, rank: index + 1 };
  });
  const gaps = r.gaps.map((raw) => {
    const g = processorExact(raw, ["code", "literature_id"]);
    return {
      code: processorText(g.code, 128),
      literature_id:
        g.literature_id === null
          ? null
          : String(parseLiteratureId(g.literature_id)),
    };
  });
  const u = processorExact(r.usage, ["items", "bytes", "tokens", "tokenizer"]),
    byteLength = new TextEncoder().encode(JSON.stringify(value)).length;
  if (
    u.items !== items.length ||
    u.bytes !== byteLength ||
    byteLength > request.budget.max_bytes ||
    u.tokens !== null ||
    u.tokenizer !== null
  )
    fail();
  const continuation = parseKnowledgeContextRequest({
    ...request,
    continuation: r.continuation,
  }).continuation;
  if (
    r.truncated !== (continuation !== null) ||
    (gaps.some((g) => g.code === "material-index-stale") &&
      request.kinds.every((kind) => kind === "knowledge")) ||
    r.coverage !==
      (gaps.some((g) => g.code === "material-index-stale")
        ? "index-stale"
        : gaps.length || r.truncated
          ? "partial"
          : "complete")
  )
    fail();
  return {
    schema_version: 4,
    score_rule: "sources-then-current-results-v1",
    ...(r.relevance_limit === RELEVANCE_RESULT_LIMIT
      ? { relevance_limit: RELEVANCE_RESULT_LIMIT }
      : {}),
    items,
    coverage: r.coverage as KnowledgeContextBundle["coverage"],
    gaps,
    usage: {
      items: items.length,
      bytes: byteLength,
      tokens: null,
      tokenizer: null,
    },
    truncated: r.truncated,
    continuation,
  };
}
