import {
  ContractValidationError,
  parseAssetId,
  parseIdentifier,
  parseLibrarySearchRequest,
  parseOptionalLibraryWindowCursor,
  parseLiteratureId,
  parseUtcTimestamp,
  parseLiteratureMetadata,
  type Identifier,
  type LiteratureMetadata,
  type LibraryQuery,
  type LibrarySort,
  type LiteratureId,
} from "./index.js";
import { tagInteger } from "./tags.js";
import {
  LIBRARY_COUNT_FLAGS,
  LIBRARY_COUNT_LIMIT,
  parseFullTextCounts,
  parseLibraryCountFlags,
  type FullTextCounts,
  type LibraryCountFlags,
} from "./library-counts.js";
import { parseFormDraftsCounts } from "./form-drafts.js";
import { validateAttachmentUrl } from "./attachments.js";
import { NOTE_LIMITS } from "./notes.js";
function tagRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const r = value as Record<string, unknown>;
  if (
    required.some((k) => !Object.hasOwn(r, k)) ||
    Object.keys(r).some((k) => !required.includes(k) && !optional.includes(k))
  )
    fail();
  return r;
}

export type IntakeBatchId = string & { readonly __brand: "IntakeBatchId" };
export const parseIntakeBatchId = (value: unknown): IntakeBatchId =>
  parseAssetId(value) as string as IntakeBatchId;
export const INTAKE_BATCH_STATES = [
  "collecting",
  "awaiting-confirmation",
  "running",
  "finished",
  "cancelled",
  "withdrawn",
] as const;
export type IntakeBatchState = (typeof INTAKE_BATCH_STATES)[number];
export type IntakeBatchResult =
  | "completed"
  | "partial"
  | "failed"
  | "interrupted";
export interface IntakeSource {
  readonly system: string;
  readonly library_id: string;
  readonly identity: "global" | "local" | "adhoc";
  readonly name: string;
}
/** Reference origin recorded on a single-item batch and item created from a reading-page reference (6.4.15). */
export interface IntakeReferenceSource {
  readonly kind: "reference";
  readonly literature_id: LiteratureId;
  readonly reference_id: string;
}
export type AddFromReferenceOutcome = "in-library" | "collected" | "added";
export interface AddFromReferenceRequest {
  readonly literature_id: LiteratureId;
  readonly reference_id: string;
  readonly doi?: string;
}
export interface AddFromReferenceResult {
  readonly outcome: AddFromReferenceOutcome;
  readonly literature_id: LiteratureId;
  readonly batch_id: IntakeBatchId | null;
  readonly title: string | null;
}
export interface IntakeProgress {
  readonly phase: "metadata" | "files" | "closing";
  readonly processed_items: number;
  readonly total_items: number;
  readonly files: {
    readonly uploaded: number;
    readonly existing: number;
    readonly attached?: number;
    readonly conflicts: number;
    readonly pending: number;
  };
}
export interface IntakeBatchRecognition {
  readonly state: "idle" | "running" | "done" | "cancelled";
  readonly recognized: number;
  readonly total: number;
}
export interface IntakeBatch {
  readonly batch_id: IntakeBatchId;
  readonly kind: "topic" | "citation" | "import" | "legacy";
  readonly label: string;
  readonly default_label: string;
  readonly renamed: boolean;
  readonly origin: "web" | "cli" | "mcp" | "migration";
  readonly created_at: string;
  readonly finished_at: string | null;
  readonly state: IntakeBatchState;
  readonly result: IntakeBatchResult | null;
  readonly confirmation: "batch" | "per-item" | "after-recognition" | null;
  readonly folder_ids: readonly string[];
  readonly confirmed_at: string | null;
  readonly initiated_by: string;
  readonly source: IntakeSource | null;
  readonly progress: IntakeProgress | null;
  readonly file_items: number;
  readonly recognition: IntakeBatchRecognition | null;
  readonly full_text: FullTextCounts;
  readonly estimates: { readonly acquire_pdf: number; readonly parse: number };
  readonly request: {
    readonly query?: string;
    readonly year_from?: number | null;
    readonly year_to?: number | null;
    readonly seed_literature_id?: string;
    readonly direction?: "references" | "cited-by";
    readonly format?: string;
    readonly file_name?: string | null;
    readonly metadata_only?: boolean;
    readonly path_folders?: boolean;
    readonly providers?: readonly string[];
    readonly source?: IntakeReferenceSource;
  };
  readonly counts: {
    readonly hits: number;
    readonly created: number;
    readonly enriched: number;
    readonly matched: number;
    readonly rejected: number;
    readonly restored: number;
    readonly conflicts: number;
    readonly possible_duplicates: number;
    readonly pending_decision: number;
    readonly needs_metadata: number;
  };
  readonly pdf: {
    readonly has_pdf: number;
    readonly unavailable: number;
    readonly pending: number;
  };
  readonly discovery_run_id: string | null;
  readonly source_failures: number;
}
export type IntakeBatchSummary = Omit<IntakeBatch, "full_text" | "estimates">;
export interface IntakeBatchListFilters {
  readonly states?: readonly IntakeBatchState[];
}
export interface IntakeBatchListRequest extends IntakeBatchListFilters {
  readonly limit: number;
  readonly cursor: string | null;
}
export type IntakeBatchQuery =
  | {
      readonly operation: "list";
      readonly request: IntakeBatchListRequest;
    }
  | {
      readonly operation: "get";
      readonly request: { readonly batch_id: IntakeBatchId };
    };
export interface IntakeBatchSummaryQuery {
  readonly operation: "list-summary";
  readonly request: IntakeBatchListRequest;
}
export interface IntakeBatchPage {
  readonly items: readonly IntakeBatch[];
  readonly next_cursor: string | null;
}
export interface IntakeBatchSummaryPage {
  readonly items: readonly IntakeBatchSummary[];
  readonly next_cursor: string | null;
}
export interface LibraryFacets extends LibraryCountFlags {
  readonly total: number;
  /** Coverage and rankings were computed from the first 10,000 matches. */
  readonly facets_truncated?: true;
  readonly coverage: {
    readonly tags: number;
    readonly keywords: number;
    readonly subject_terms: number;
  };
  readonly tags: readonly {
    readonly tag_id: string;
    readonly value: string;
    readonly count: number;
  }[];
  readonly keywords: readonly {
    readonly value: string;
    readonly count: number;
    readonly tag: { readonly tag_id: string; readonly name: string } | null;
  }[];
  readonly subject_terms: readonly {
    readonly value: string;
    readonly count: number;
  }[];
}
/** Query scopes skip existing PDFs/exhaustion; explicit Literature IDs retain all targets. */
export type AcquirePdfSelector =
  | {
      readonly kind: "query";
      readonly query: LibraryQuery;
      readonly sort: LibrarySort;
      readonly limit: number | null;
    }
  | {
      readonly kind: "literatures";
      readonly literature_ids: readonly LiteratureId[];
    };
export interface AcquirePdfCounts {
  readonly matched: number;
  readonly process: number;
  readonly skipped_has_pdf: number;
  readonly skipped_unavailable: number;
  readonly over_limit: number;
}
export interface AcquirePdfScope {
  readonly selector: AcquirePdfSelector;
  readonly counts: AcquirePdfCounts;
}
export interface ParseDocumentCounts {
  readonly matched: number;
  readonly process: number;
  readonly skipped_no_pdf: number;
  readonly skipped_parsed: number;
  readonly over_limit: number;
}
export interface ParseDocumentScope {
  readonly selector: AcquirePdfSelector;
  readonly counts: ParseDocumentCounts;
}
export type IntakeTaskScope =
  | AcquirePdfScope
  | ParseDocumentScope
  | import("./form-drafts.js").FormDraftsScope;
export function parseIntakeTaskScope(value: unknown): IntakeTaskScope {
  const r = tagRecord(value, ["selector", "counts"]);
  if (
    r.counts &&
    typeof r.counts === "object" &&
    "skipped_no_raw_parse" in r.counts
  )
    return {
      selector: parseAcquirePdfSelector(r.selector),
      counts: parseFormDraftsCounts(r.counts),
    };
  if (
    r.counts &&
    typeof r.counts === "object" &&
    "skipped_no_pdf" in r.counts
  ) {
    const c = tagRecord(r.counts, [
      "matched",
      "process",
      "skipped_no_pdf",
      "skipped_parsed",
      "over_limit",
    ]);
    const counts = {
      matched: tagInteger(c.matched),
      process: tagInteger(c.process),
      skipped_no_pdf: tagInteger(c.skipped_no_pdf),
      skipped_parsed: tagInteger(c.skipped_parsed),
      over_limit: tagInteger(c.over_limit),
    };
    if (
      counts.matched !==
      counts.process +
        counts.skipped_no_pdf +
        counts.skipped_parsed +
        counts.over_limit
    )
      fail();
    return { selector: parseAcquirePdfSelector(r.selector), counts };
  }
  return parseAcquirePdfScope(value);
}
function fail(): never {
  throw new ContractValidationError(["intake"]);
}
function text(value: unknown, max = 8192, multiline = false): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > max ||
    /[\p{Cc}\p{Cf}]/u.test(multiline ? value.replace(/[\r\n\t]/gu, "") : value)
  )
    fail();
  return value.trim().normalize("NFC");
}
function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}
function member<T extends string>(value: unknown, choices: readonly T[]): T {
  if (!choices.includes(value as T)) fail();
  return value as T;
}
export function parseIntakeBatchQuery(value: unknown): IntakeBatchQuery {
  const e = tagRecord(value, ["operation", "request"]);
  if (e.operation === "get") {
    const r = tagRecord(e.request, ["batch_id"]);
    return {
      operation: "get",
      request: { batch_id: parseIntakeBatchId(r.batch_id) },
    };
  }
  if (e.operation !== "list") fail();
  return { operation: "list", request: parseIntakeBatchListRequest(e.request) };
}
export function parseIntakeBatchSummaryQuery(
  value: unknown,
): IntakeBatchSummaryQuery {
  const e = tagRecord(value, ["operation", "request"]);
  if (e.operation !== "list-summary") fail();
  return {
    operation: "list-summary",
    request: parseIntakeBatchListRequest(e.request),
  };
}
export function parseIntakeBatchListFilters(
  r: Record<string, unknown>,
): IntakeBatchListFilters {
  let states: readonly IntakeBatchState[] | undefined;
  if (r.states !== undefined) {
    if (!Array.isArray(r.states) || r.states.length > 64) fail();
    states = [...new Set(r.states.map((s) => member(s, INTAKE_BATCH_STATES)))];
  }
  return {
    ...(states === undefined ? {} : { states }),
  };
}
function parseIntakeBatchListRequest(value: unknown): IntakeBatchListRequest {
  const input = tagRecord(value, [], ["limit", "cursor", "states"]);
  const limit = input.limit === undefined ? 50 : tagInteger(input.limit, 1);
  if (limit > 100) fail();
  const cursor =
    input.cursor === undefined || input.cursor === null
      ? null
      : text(input.cursor, 512);
  if (cursor !== null && !/^[A-Za-z0-9_-]+$/u.test(cursor)) fail();
  return { limit, cursor, ...parseIntakeBatchListFilters(input) };
}
export function parseIntakeReferenceSource(
  value: unknown,
): IntakeReferenceSource {
  const r = tagRecord(value, ["kind", "literature_id", "reference_id"]);
  if (r.kind !== "reference") fail();
  return {
    kind: "reference",
    literature_id: parseLiteratureId(r.literature_id),
    reference_id: text(r.reference_id, 256),
  };
}
function decodeUriSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
/**
 * Extract canonical DOIs from text or URLs (shared by 6.4.6 PDF clues,
 * 6.4.12 lookup lines, and 6.4.15 reference-request DOI validation).
 */
export function extractDois(value: string): readonly Identifier[] {
  const seen = new Map<string, Identifier>();
  for (const match of decodeUriSafe(value)
    .normalize("NFKC")
    .matchAll(/(?<!\d)10\.\d{4,9}\/[^\s"'<>]+/giu)) {
    try {
      const id = parseIdentifier({
        namespace: "doi",
        value: match[0]
          .replace(/[.,;:)\]}]+$/u, "")
          .replace(/\/(?:full|abstract|pdf|epdf|html)$/iu, "")
          .replace(/\.pdf$/iu, ""),
      });
      seen.set(id.value, id);
    } catch (error) {
      if (!(error instanceof ContractValidationError)) throw error;
    }
  }
  return [...seen.values()];
}
export function parseAddFromReferenceRequest(
  value: unknown,
): AddFromReferenceRequest {
  const r = tagRecord(value, ["literature_id", "reference_id"], ["doi"]);
  let doi: string | undefined;
  if (r.doi !== undefined) {
    const raw = text(r.doi, 512);
    const decoded = decodeUriSafe(raw).normalize("NFKC");
    const body = decoded.replace(/^doi:\s*/iu, "");
    if (
      /\s/u.test(body) ||
      !/^(?:https?:\/\/|doi:\s*|10\.\d{4,9}\/)/iu.test(decoded)
    )
      fail();
    const found = extractDois(raw);
    if (found.length !== 1) fail();
    doi = found[0]!.value;
  }
  return {
    literature_id: parseLiteratureId(r.literature_id),
    reference_id: text(r.reference_id, 256),
    ...(doi === undefined ? {} : { doi }),
  };
}
export function parseAddFromReferenceResult(
  value: unknown,
): AddFromReferenceResult {
  const r = tagRecord(value, ["outcome", "literature_id", "batch_id", "title"]);
  const outcome = member(r.outcome, [
    "in-library",
    "collected",
    "added",
  ] as const);
  const batch_id = r.batch_id === null ? null : parseIntakeBatchId(r.batch_id);
  if (
    (outcome === "added" && batch_id === null) ||
    (outcome !== "added" && batch_id !== null)
  )
    fail();
  return {
    outcome,
    literature_id: parseLiteratureId(r.literature_id),
    batch_id,
    title: nullableText(r.title),
  };
}
export function parseIntakeBatchRename(value: unknown) {
  const r = tagRecord(value, ["batch_id", "label"]);
  return {
    batch_id: parseIntakeBatchId(r.batch_id),
    label: r.label === null ? null : text(r.label, 120),
  };
}
export function parseLibraryFacetsRequest(value: unknown) {
  const r = tagRecord(value, ["query", "limit"], ["window_cursor"]);
  const limit = tagInteger(r.limit, 1);
  if (limit > 30) fail();
  const query = parseLibrarySearchRequest({ query: r.query }).query;
  return { query, limit, ...parseOptionalLibraryWindowCursor(r, query) };
}
export function parseAcquirePdfSelector(value: unknown): AcquirePdfSelector {
  const r = tagRecord(
    value,
    ["kind"],
    ["query", "sort", "limit", "literature_ids"],
  );
  if (r.kind === "literatures") {
    tagRecord(value, ["kind", "literature_ids"]);
    if (
      !Array.isArray(r.literature_ids) ||
      !r.literature_ids.length ||
      r.literature_ids.length > 10000
    )
      fail();
    return {
      kind: "literatures",
      literature_ids: [...new Set(r.literature_ids.map(parseLiteratureId))],
    };
  }
  if (r.kind !== "query") fail();
  tagRecord(value, ["kind", "query", "sort", "limit"]);
  const parsed = parseLibrarySearchRequest({ query: r.query, sort: r.sort });
  return {
    kind: "query",
    query: parsed.query,
    sort: parsed.sort,
    limit: r.limit === null ? null : tagInteger(r.limit, 1),
  };
}
export function parseAcquirePdfCounts(value: unknown): AcquirePdfCounts {
  const r = tagRecord(value, [
    "matched",
    "process",
    "skipped_has_pdf",
    "skipped_unavailable",
    "over_limit",
  ]);
  const counts = {
    matched: tagInteger(r.matched),
    process: tagInteger(r.process),
    skipped_has_pdf: tagInteger(r.skipped_has_pdf),
    skipped_unavailable: tagInteger(r.skipped_unavailable),
    over_limit: tagInteger(r.over_limit),
  };
  if (
    counts.matched !==
    counts.process +
      counts.skipped_has_pdf +
      counts.skipped_unavailable +
      counts.over_limit
  )
    fail();
  return counts;
}
export function parseAcquirePdfScope(value: unknown): AcquirePdfScope {
  const r = tagRecord(value, ["selector", "counts"]);
  return {
    selector: parseAcquirePdfSelector(r.selector),
    counts: parseAcquirePdfCounts(r.counts),
  };
}
const INTAKE_BATCH_SUMMARY_FIELDS = [
  "batch_id",
  "kind",
  "label",
  "default_label",
  "renamed",
  "origin",
  "created_at",
  "finished_at",
  "state",
  "result",
  "confirmation",
  "folder_ids",
  "confirmed_at",
  "initiated_by",
  "source",
  "progress",
  "file_items",
  "recognition",
  "request",
  "counts",
  "pdf",
  "discovery_run_id",
  "source_failures",
] as const satisfies readonly (keyof IntakeBatchSummary)[];

export function parseIntakeBatch(value: unknown): IntakeBatch {
  const r = tagRecord(value, [
    ...INTAKE_BATCH_SUMMARY_FIELDS,
    "full_text",
    "estimates",
  ]);
  const batch = parseIntakeBatchFields(r);
  const estimates = tagRecord(r.estimates, ["acquire_pdf", "parse"]);
  return {
    full_text: parseFullTextCounts(r.full_text),
    estimates: {
      acquire_pdf: tagInteger(estimates.acquire_pdf),
      parse: tagInteger(estimates.parse),
    },
    ...batch,
  };
}
export function parseIntakeBatchSummary(value: unknown): IntakeBatchSummary {
  return parseIntakeBatchFields(tagRecord(value, INTAKE_BATCH_SUMMARY_FIELDS));
}
function parseIntakeBatchFields(
  r: Record<string, unknown>,
): IntakeBatchSummary {
  const kind = member(r.kind, [
    "topic",
    "citation",
    "import",
    "legacy",
  ] as const);
  const state = member(r.state, INTAKE_BATCH_STATES);
  const result =
    r.result === null
      ? null
      : member(r.result, [
          "completed",
          "partial",
          "failed",
          "interrupted",
        ] as const);
  if (
    (state === "finished" && result === null) ||
    (state !== "finished" && state !== "withdrawn" && result !== null)
  )
    fail();
  const confirmation =
    r.confirmation === null
      ? null
      : member(r.confirmation, [
          "batch",
          "per-item",
          "after-recognition",
        ] as const);
  if (kind !== "import" && confirmation !== null) fail();
  if (
    !Array.isArray(r.folder_ids) ||
    r.folder_ids.length > INTAKE_LIMITS.folder_ids
  )
    fail();
  const folder_ids = [...new Set(r.folder_ids.map(parseAssetId))];
  if (
    folder_ids.length !== r.folder_ids.length ||
    (kind !== "import" && folder_ids.length > 0)
  )
    fail();
  let source: IntakeSource | null = null;
  if (r.source !== null) {
    const s = tagRecord(r.source, ["system", "library_id", "identity", "name"]);
    const identity = member(s.identity, ["global", "local", "adhoc"] as const);
    source = {
      system: text(s.system, 64),
      library_id:
        identity === "adhoc" && s.library_id === ""
          ? ""
          : text(s.library_id, 1024),
      identity,
      name: identity === "adhoc" && s.name === "" ? "" : text(s.name, 1024),
    };
  }
  if (kind !== "import" && source !== null) fail();
  let progress: IntakeProgress | null = null;
  if (r.progress !== null) {
    if (kind !== "import" || state !== "running") fail();
    const p = tagRecord(r.progress, [
      "phase",
      "processed_items",
      "total_items",
      "files",
    ]);
    const f = tagRecord(
      p.files,
      ["uploaded", "existing", "conflicts", "pending"],
      ["attached"],
    );
    progress = {
      phase: member(p.phase, ["metadata", "files", "closing"] as const),
      processed_items: tagInteger(p.processed_items),
      total_items: tagInteger(p.total_items),
      files: {
        uploaded: tagInteger(f.uploaded),
        existing: tagInteger(f.existing),
        ...(f.attached === undefined
          ? {}
          : { attached: tagInteger(f.attached) }),
        conflicts: tagInteger(f.conflicts),
        pending: tagInteger(f.pending),
      },
    };
    if (progress.processed_items > progress.total_items) fail();
  }
  const file_items = tagInteger(r.file_items);
  if (kind !== "import" && file_items !== 0) fail();
  const confirmed_at =
    r.confirmed_at === null ? null : parseUtcTimestamp(r.confirmed_at);
  const expectsRecognition =
    kind === "import" &&
    file_items > 0 &&
    confirmed_at === null &&
    (state === "collecting" || state === "awaiting-confirmation");
  let recognition: IntakeBatchRecognition | null = null;
  if (r.recognition !== null) {
    if (!expectsRecognition) fail();
    const rec = tagRecord(r.recognition, ["state", "recognized", "total"]);
    const recState = member(rec.state, [
      "idle",
      "running",
      "done",
      "cancelled",
    ] as const);
    const recognized = tagInteger(rec.recognized);
    const total = tagInteger(rec.total);
    if (recognized > total || total > file_items) fail();
    recognition = { state: recState, recognized, total };
  } else if (expectsRecognition) {
    fail();
  }
  const initiated_by = text(r.initiated_by, 128);
  if (
    !/^(?:local:(?:web|cli|mcp)|web-key|migration|device:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.test(
      initiated_by,
    )
  )
    fail();
  const c = tagRecord(r.counts, [
    "hits",
    "created",
    "enriched",
    "matched",
    "rejected",
    "restored",
    "conflicts",
    "possible_duplicates",
    "pending_decision",
    "needs_metadata",
  ]);
  const counts = {
    hits: tagInteger(c.hits),
    created: tagInteger(c.created),
    enriched: tagInteger(c.enriched),
    matched: tagInteger(c.matched),
    rejected: tagInteger(c.rejected),
    restored: tagInteger(c.restored),
    conflicts: tagInteger(c.conflicts),
    possible_duplicates: tagInteger(c.possible_duplicates),
    pending_decision: tagInteger(c.pending_decision),
    needs_metadata: tagInteger(c.needs_metadata),
  };
  if (
    kind === "legacy"
      ? counts.created + counts.enriched + counts.matched + counts.rejected !==
        0
      : counts.hits !==
        counts.created + counts.enriched + counts.matched + counts.restored
  )
    fail();
  if (kind !== "import" && counts.rejected !== 0) fail();
  const p = tagRecord(r.pdf, ["has_pdf", "unavailable", "pending"]);
  const pdf = {
    has_pdf: tagInteger(p.has_pdf),
    unavailable: tagInteger(p.unavailable),
    pending: tagInteger(p.pending),
  };
  if (
    pdf.has_pdf + pdf.unavailable + pdf.pending !== counts.hits ||
    typeof r.renamed !== "boolean"
  )
    fail();
  const q = tagRecord(
    r.request,
    [],
    kind === "topic"
      ? ["query", "year_from", "year_to", "providers"]
      : kind === "citation"
        ? ["seed_literature_id", "direction", "providers"]
        : kind === "import"
          ? ["format", "file_name", "metadata_only", "path_folders", "source"]
          : [],
  );
  const request: IntakeBatch["request"] = {
    ...(q.query === undefined ? {} : { query: text(q.query, 8192, true) }),
    ...(q.seed_literature_id === undefined
      ? {}
      : { seed_literature_id: parseLiteratureId(q.seed_literature_id) }),
    ...(q.direction === undefined
      ? {}
      : {
          direction: member(q.direction, ["references", "cited-by"] as const),
        }),
    ...(q.format === undefined ? {} : { format: text(q.format) }),
    ...(q.metadata_only === undefined
      ? {}
      : {
          metadata_only:
            typeof q.metadata_only === "boolean" ? q.metadata_only : fail(),
        }),
    ...(q.path_folders === undefined
      ? {}
      : {
          path_folders:
            typeof q.path_folders === "boolean" ? q.path_folders : fail(),
        }),
    ...(q.file_name === undefined
      ? {}
      : { file_name: nullableText(q.file_name) }),
    ...(q.source === undefined
      ? {}
      : { source: parseIntakeReferenceSource(q.source) }),
    ...(q.providers === undefined
      ? {}
      : {
          providers: (() => {
            if (!Array.isArray(q.providers)) fail();
            return q.providers.map((v) => text(v, 128));
          })(),
        }),
    ...Object.fromEntries(
      ["year_from", "year_to"]
        .filter((k) => q[k] !== undefined)
        .map((k) => {
          const year = q[k] === null ? null : tagInteger(q[k], 1);
          if (year !== null && year > 9999) fail();
          return [k, year];
        }),
    ),
  };
  if (
    request.year_from != null &&
    request.year_to != null &&
    request.year_from > request.year_to
  )
    fail();
  const label = text(r.label, 8192, !r.renamed),
    default_label = text(r.default_label, 8192, true);
  if (
    (!r.renamed && label !== default_label) ||
    (r.renamed && label.length > 120)
  )
    fail();
  return {
    batch_id: parseIntakeBatchId(r.batch_id),
    kind,
    label,
    default_label,
    renamed: r.renamed,
    origin: member(r.origin, ["web", "cli", "mcp", "migration"] as const),
    created_at: parseUtcTimestamp(r.created_at),
    finished_at:
      r.finished_at === null ? null : parseUtcTimestamp(r.finished_at),
    state,
    result,
    confirmation,
    folder_ids,
    source,
    progress,
    file_items,
    recognition,
    initiated_by,
    confirmed_at,
    request,
    counts,
    pdf,
    discovery_run_id:
      r.discovery_run_id === null ? null : parseAssetId(r.discovery_run_id),
    source_failures: tagInteger(r.source_failures),
  };
}
export function parseIntakeBatchPage(value: unknown): IntakeBatchPage {
  return parseIntakeBatchListPage(value, parseIntakeBatch);
}
export function parseIntakeBatchSummaryPage(
  value: unknown,
): IntakeBatchSummaryPage {
  return parseIntakeBatchListPage(value, parseIntakeBatchSummary);
}
function parseIntakeBatchListPage<T>(
  value: unknown,
  parse: (item: unknown) => T,
) {
  const r = tagRecord(value, ["items", "next_cursor"]);
  if (!Array.isArray(r.items) || r.items.length > 100) fail();
  return {
    items: r.items.map(parse),
    next_cursor: r.next_cursor === null ? null : text(r.next_cursor, 512),
  };
}
export function parseLibraryFacets(value: unknown): LibraryFacets {
  const r = tagRecord(
      value,
      ["total", "coverage", "tags", "keywords", "subject_terms"],
      [...LIBRARY_COUNT_FLAGS, "facets_truncated"],
    ),
    total = tagInteger(r.total),
    c = tagRecord(r.coverage, ["tags", "keywords", "subject_terms"]),
    coverage = {
      tags: tagInteger(c.tags),
      keywords: tagInteger(c.keywords),
      subject_terms: tagInteger(c.subject_terms),
    };
  const flags = parseLibraryCountFlags(r, total);
  const limited = Object.hasOwn(r, "facets_truncated");
  if (
    (limited && (r.facets_truncated !== true || total < LIBRARY_COUNT_LIMIT)) ||
    (flags.count_truncated && !limited)
  )
    fail();
  if (
    Object.values(coverage).some(
      (count) => count > (limited ? LIBRARY_COUNT_LIMIT : total),
    )
  )
    fail();
  const terms = (
    v: unknown,
    covered: number,
    extra: readonly string[] = [],
  ) => {
    if (!Array.isArray(v) || v.length > 30) fail();
    return v.map((x) => {
      const row = tagRecord(x, ["value", "count", ...extra]);
      const count = tagInteger(row.count, 1);
      if (count > covered) fail();
      return { row, value: text(row.value), count };
    });
  };
  return {
    total,
    ...flags,
    ...(limited ? { facets_truncated: true as const } : {}),
    coverage,
    tags: terms(r.tags, coverage.tags, ["tag_id"]).map(({ row, ...term }) => ({
      ...term,
      tag_id: parseAssetId(row.tag_id),
    })),
    keywords: terms(r.keywords, coverage.keywords, ["tag"]).map(
      ({ row, ...term }) => {
        const tag =
          row.tag === null ? null : tagRecord(row.tag, ["tag_id", "name"]);
        return {
          ...term,
          tag:
            tag === null
              ? null
              : { tag_id: parseAssetId(tag.tag_id), name: text(tag.name) },
        };
      },
    ),
    subject_terms: terms(r.subject_terms, coverage.subject_terms).map(
      ({ value, count }) => ({ value, count }),
    ),
  };
}

export const INTAKE_LIMITS = {
  request_bytes: 8 * 1024 * 1024,
  json_request_bytes: 64 * 1024,
  page_request_bytes: 640 * 1024,
  batch_bytes: 256 * 1024 * 1024,
  records: 50_000,
  parts: 1024,
  groups: 10_000,
  page_items: 200,
  disk_reserve_bytes: 256 * 1024 * 1024,
  expiry_ms: 7 * 24 * 60 * 60 * 1000,
  /** Non-empty lines of a `lookup` batch, all segments together. */
  lookup_lines: 200,
  /** Code points of a `lookup` title after normalization. */
  lookup_title_codepoints: 500,
  /** Maximum target folders specified when creating an intake batch. */
  folder_ids: 100,
} as const;
export interface IntakeGroup {
  readonly external_id: string;
  readonly parent_external_id: string | null;
  readonly name: string;
}
export interface IntakeFile {
  readonly external_id: string;
  readonly file_name: string;
  readonly media_type: string;
  readonly preferred: boolean;
  readonly size_bytes: number | null;
  readonly sha256: string | null;
  /** MD5 the source declares for the file (Zotero); only to help a carrier find it. */
  readonly md5?: string | null;
}
export interface IntakeAnnotation {
  readonly external_id: string;
  readonly file_external_id: string;
  readonly kind: "highlight" | "underline" | "region" | "note" | "text" | "ink";
  readonly quote: string;
  readonly note: string;
  readonly color: string | null;
  /** 0-based page of the PDF. */
  readonly page_index: number | null;
  readonly coordinate_space: "pdf-bottom-left" | "normalized-top-left";
  /**
   * `pdf-bottom-left` (Zotero's `annotationPosition.rects`): the corners
   * `[x1, y1, x2, y2]` in the page's PDF user space, origin bottom-left, in points.
   */
  readonly rects: readonly (readonly [number, number, number, number])[];
}
export interface IntakeLink {
  readonly external_id: string;
  readonly url: string;
  readonly label: string | null;
}
export interface IntakeNote {
  readonly external_id: string;
  readonly markdown: string;
  readonly title: string | null;
}
export interface IntakeNoteTooLongItem {
  readonly external_id: string;
  readonly record_external_id: string;
  readonly source_ref: string;
  readonly preview: string;
}
export interface IntakeDiffersFromPrimaryItem {
  readonly file_id: string;
  readonly file_name: string;
  readonly literature_id: string;
  readonly title: string | null;
}
export interface IntakeNoteKeptLocalItem {
  readonly literature_id: string;
  readonly literature_title: string | null;
  readonly note_id: string;
  readonly display_title: string | null;
}
export interface IntakeAttachmentsSummary {
  /** Attachment files saved (excluding primary-PDF differs-from-primary attachments). */
  readonly files: number;
  /** Newly imported notes. */
  readonly notes: number;
  /** Newly added links. */
  readonly links: number;
  /** Primary-PDF candidates differing from an existing primary PDF and saved as attachments. */
  readonly differs_from_primary: number;
  /** Unmodified Zotero notes updated on re-import. */
  readonly notes_updated: number;
  /** Locally edited Zotero notes preserved on re-import. */
  readonly notes_kept_local: number;
  /** User-removed attachments, links or notes not re-added on re-import. */
  readonly removed_not_restored: number;
  /** Per-file details for differs_from_primary (at most 200 items). */
  readonly differs_from_primary_items?: readonly IntakeDiffersFromPrimaryItem[];
  /** Per-note details for notes_kept_local (at most 200 items). */
  readonly notes_kept_local_items?: readonly IntakeNoteKeptLocalItem[];
  /** Per-note details for notes exceeding the length limit (at most 200 items). */
  readonly notes_too_long_items?: readonly IntakeNoteTooLongItem[];
}
export function emptyIntakeAttachmentsSummary(): IntakeAttachmentsSummary {
  return {
    files: 0,
    notes: 0,
    links: 0,
    differs_from_primary: 0,
    notes_updated: 0,
    notes_kept_local: 0,
    removed_not_restored: 0,
  };
}
export interface IntakeItem {
  readonly external_id: string;
  readonly metadata: LiteratureMetadata;
  readonly source_type: string | null;
  readonly groups: readonly string[];
  readonly user_tags: readonly string[];
  readonly files: readonly IntakeFile[];
  readonly links?: readonly IntakeLink[];
  readonly notes?: readonly IntakeNote[];
  readonly annotations: readonly IntakeAnnotation[];
  /**
   * The item is only its one file (a standalone PDF of a source library): it
   * becomes a file-only item when that file was sent to /file-items before
   * preview, and is otherwise excluded as standalone-file-missing.
   */
  readonly file_only?: true;
}
export interface IntakeExcluded {
  readonly kind: string;
  readonly count: number;
}
export interface IntakeData {
  readonly records: readonly IntakeItem[];
  readonly groups: readonly IntakeGroup[];
  readonly excluded: readonly IntakeExcluded[];
}
export interface IntakeAdapterItem {
  readonly external_id?: string;
  readonly record_index: number;
  readonly record: IntakeItem | null;
  readonly reason: string | null;
}
export interface IntakeAdapterResult {
  readonly items: readonly IntakeAdapterItem[];
  readonly groups: readonly IntakeGroup[];
  readonly excluded: readonly IntakeExcluded[];
  /** Notes dropped by the adapter because their Markdown exceeded the note body limit. */
  readonly notes_too_long?: readonly {
    readonly external_id: string;
    readonly record_external_id: string;
    readonly preview: string;
  }[];
  /**
   * An item may name a group the batch never received: that membership is
   * dropped instead of failing with intake-group-missing (Zotero, 6.4.9).
   */
  readonly optional_group_references?: true;
}
/** Pure conversion only. No I/O, randomness, clock, database or network. */
export interface IntakeAdapter {
  readonly format: string;
  decode(data: unknown, sequence: number): IntakeAdapterResult;
}
export interface IntakeItemResult {
  readonly sequence: number;
  readonly record_index: number;
  readonly external_id: string;
  readonly disposition:
    | "created"
    | "enriched"
    | "matched"
    | "conflict"
    | "rejected"
    | "restored"
    | "pending-decision"
    | "excluded";
  readonly literature_id: string | null;
  readonly meta_literature_id: string | null;
  readonly reason: string | null;
  /** `lookup` batches only: the submitted line (1-based number, trimmed text). */
  readonly line?: IntakeLookupLine;
  /** `lookup-candidates` items only: possible works, at most three. */
  readonly candidates?: readonly {
    readonly title: string | null;
    readonly first_author: string | null;
    readonly publication_year: number | null;
    readonly identifiers: LiteratureMetadata["identifiers"];
  }[];
  /** Reference-added single-item batches only: originating paper and reference. */
  readonly source?: IntakeReferenceSource;
}
export interface IntakeLookupLine {
  readonly number: number;
  readonly text: string;
}
export type IntakeLookupKind = "doi" | "arxiv" | "pmid" | "title";
/** Why a submitted line was not looked up, or why a looked-up line was not added. */
export const INTAKE_LOOKUP_REASONS = [
  "lookup-unsupported-url",
  "lookup-too-short",
  "lookup-too-long",
  "duplicate-line",
  "lookup-candidates",
  "lookup-unrecognized",
] as const;
export type IntakeLookupReason = (typeof INTAKE_LOOKUP_REASONS)[number];
/** One `lookup` line of a batch item, while the batch is not finished. */
export interface IntakeLookupItem {
  readonly line: number;
  readonly text: string;
  /** null for a refused or repeated line. */
  readonly kind: IntakeLookupKind | null;
  readonly reason: Extract<
    IntakeLookupReason,
    | "lookup-unsupported-url"
    | "lookup-too-short"
    | "lookup-too-long"
    | "duplicate-line"
  > | null;
  readonly outcome:
    | "pending"
    | "recognized"
    | "existing"
    | "candidates"
    | "unrecognized"
    | "rejected"
    | "duplicate";
  /** The recognized work; null unless outcome is recognized or existing. */
  readonly found: {
    readonly title: string | null;
    readonly first_author: string | null;
    readonly publication_year: number | null;
    readonly identifiers: LiteratureMetadata["identifiers"];
  } | null;
}
/** Line counts of a `lookup` batch; the four outcomes are mutually exclusive. */
export interface IntakeLookupSummary {
  /** Every non-empty line, including refused and repeated ones. */
  readonly lines: number;
  /** Recognized and new to this library. */
  readonly recognized: number;
  /** Recognized and already in this library (report: matched, enriched or restored). */
  readonly existing: number;
  /** Several possible works and no choice yet; not added. */
  readonly candidates: number;
  /** Not recognized (or decided none of the candidates). */
  readonly unrecognized: number;
  /** Of the unrecognized, how many the user decided to add as given. */
  readonly included: number;
  readonly rejected: number;
  readonly duplicates: number;
  /** Recognition not finished yet; always 0 in a report. */
  readonly pending: number;
}
/** Result of the local synchronous lookup entries (CLI `import lookup`, stdio MCP `add_literatures`). */
export interface IntakeLookupResult {
  readonly intake_batch_id: IntakeBatchId;
  readonly summary: IntakeLookupSummary;
  /** Lines admitted to the library, in line order. */
  readonly added: readonly {
    readonly line: number;
    readonly text: string;
    readonly disposition: "created" | "enriched" | "matched" | "restored";
    readonly literature_id: string;
    readonly title: string | null;
  }[];
  /** Lines not admitted, in line order; retry them with a more exact identifier. */
  readonly not_added: readonly {
    readonly line: number;
    readonly text: string;
    readonly disposition: IntakeItemResult["disposition"];
    readonly reason: string | null;
    /** Only for reason lookup-candidates: the possible works, at most three. */
    readonly candidates: readonly {
      readonly title: string | null;
      readonly first_author: string | null;
      readonly publication_year: number | null;
      readonly identifiers: LiteratureMetadata["identifiers"];
    }[];
  }[];
}
export type IntakeFileUse = "primary-pdf" | "attachment";
export interface IntakeFileStatus {
  readonly file_id: string;
  readonly external_id: string;
  readonly record_external_id: string;
  readonly literature_id: string;
  readonly file_name: string;
  readonly use?: IntakeFileUse;
  readonly media_type?: string;
  readonly size_bytes: number | null;
  readonly expected_sha256: string | null;
  readonly action: "upload" | "hash";
  readonly status:
    | "pending"
    | "uploaded"
    | "existing"
    | "attached"
    | "conflict";
  readonly sha256: string | null;
  readonly reason: string | null;
}
/** Why a PDF's own clues (information, XMP, first-page text) could not be read. */
export const INTAKE_CLUES_UNREAD_REASONS = [
  "reader-unavailable",
  "reader-timeout",
  "reader-failed",
  "encrypted-pdf",
  "invalid-pdf",
  "image-only",
] as const;
export type IntakeCluesUnreadReason =
  (typeof INTAKE_CLUES_UNREAD_REASONS)[number];
export interface IntakeCluesUnread {
  readonly total: number;
  /** Every reason is present; `total` is their sum. */
  readonly by_reason: Readonly<Record<IntakeCluesUnreadReason, number>>;
}
export function emptyIntakeCluesUnread(): IntakeCluesUnread {
  return {
    total: 0,
    by_reason: Object.fromEntries(
      INTAKE_CLUES_UNREAD_REASONS.map((reason) => [reason, 0]),
    ) as Record<IntakeCluesUnreadReason, number>,
  };
}
export function parseIntakeCluesUnread(value: unknown): IntakeCluesUnread {
  const r = importObject(value, ["total", "by_reason"]);
  const counts = importObject(r.by_reason, INTAKE_CLUES_UNREAD_REASONS);
  const by_reason = Object.fromEntries(
    INTAKE_CLUES_UNREAD_REASONS.map((reason) => [
      reason,
      importInteger(counts[reason]),
    ]),
  ) as Record<IntakeCluesUnreadReason, number>;
  const total = importInteger(r.total);
  if (Object.values(by_reason).reduce((a, b) => a + b, 0) !== total)
    throw new ContractValidationError();
  return { total, by_reason };
}
/**
 * Why a source annotation was not imported (literature materials 6.4.13).
 * `quote-invalid`: a highlight or underline whose text is empty or longer
 * than a reading mark's quote allows.
 */
export const INTAKE_ANNOTATION_REASONS = [
  "unsupported-kind",
  "annotation-other-file",
  "pdf-differs",
  "file-missing",
  "position-invalid",
  "comment-too-long",
  "quote-invalid",
  "already-imported",
] as const;
export type IntakeAnnotationReason = (typeof INTAKE_ANNOTATION_REASONS)[number];
export function emptyIntakeAnnotationReasons(): Record<
  IntakeAnnotationReason,
  number
> {
  return Object.fromEntries(
    INTAKE_ANNOTATION_REASONS.map((reason) => [reason, 0]),
  ) as Record<IntakeAnnotationReason, number>;
}
export interface IntakeSummary {
  readonly full_text: FullTextCounts;
  readonly records: {
    readonly created: number;
    readonly enriched: number;
    readonly matched: number;
    readonly conflicts: number;
    readonly rejected: number;
    readonly restored: number;
    readonly possible_duplicates: number;
    readonly pending_decision: number;
    readonly needs_metadata: number;
    /**
     * Files whose PDF clues could not be read, by reason. Preview and report
     * responses always carry it; summaries saved before it existed do not.
     */
    readonly clues_unread?: IntakeCluesUnread;
  };
  readonly files: {
    readonly upload: number;
    readonly hash: number;
    readonly uploaded: number;
    readonly existing: number;
    readonly attached?: number;
    readonly conflicts: number;
    readonly missing: number;
    readonly unpaired: number;
  };
  readonly attachments?: IntakeAttachmentsSummary;
  readonly annotations: {
    readonly supported: number;
    readonly unsupported: number;
    /** Reading marks written from source annotations; 0 outside `zotero-api`. */
    readonly imported: number;
    /** Supported and still waiting: for `zotero-api`, on the file of a record whose bytes have not been settled yet. */
    readonly deferred: number;
    /**
     * `zotero-api` batches only (literature materials 6.4.13). A preview: the
     * annotations that will be imported when their file arrives and matches.
     * A report: imported plus those still waiting for their file.
     */
    readonly importable?: number;
    /** `zotero-api` batches only: every reason is present. */
    readonly by_reason?: Readonly<Record<IntakeAnnotationReason, number>>;
  };
  readonly excluded: readonly IntakeExcluded[];
  /** Folder hierarchy built from uploaded relative paths (6.4.18), or null when path_folders is off. */
  readonly path_folders: IntakePathFoldersSummary | null;
  /** `lookup` batches only. */
  readonly lookup?: IntakeLookupSummary;
}
export interface IntakePathFoldersSummary {
  readonly created: number;
  readonly reused: number;
  readonly placed: number;
}
export type IntakeRecognitionStep = 1 | 2 | 3;
export interface IntakeRecognitionCurrent {
  readonly file_name: string;
  readonly step: IntakeRecognitionStep;
}
export interface IntakeRecognitionProgress {
  readonly state: "idle" | "running" | "done" | "cancelled";
  readonly recognized: number;
  readonly total: number;
  /** Earliest-uploaded file currently being recognized and its step (6.4.6), or null when not running. */
  readonly current: IntakeRecognitionCurrent | null;
  readonly reason?: IntakeRecognitionReason;
}
export interface IntakePreview {
  readonly batch: IntakeBatch;
  readonly estimated: true;
  readonly summary: IntakeSummary;
  readonly recognition: IntakeRecognitionProgress;
}
export interface IntakeReport {
  readonly batch: IntakeBatch;
  readonly estimated: false;
  readonly summary: IntakeSummary;
  readonly items: readonly IntakeItemResult[];
  readonly next_cursor: string | null;
}
export interface ExternalObjectMapping {
  readonly library_key: string;
  readonly object_kind: "record" | "group" | "file" | "annotation";
  readonly external_id: string;
  readonly internal_id: string;
  readonly state: "pending" | "settled";
  readonly content_sha256: string | null;
  readonly observation_id: string | null;
}
export function importObject(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractValidationError();
  const r = value as Record<string, unknown>;
  if (
    required.some((k) => !Object.hasOwn(r, k)) ||
    Object.keys(r).some((k) => !required.includes(k) && !optional.includes(k))
  )
    throw new ContractValidationError();
  return r;
}
export function importString(value: unknown, max = 1024): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /\p{Cc}/u.test(value)
  )
    throw new ContractValidationError();
  return value.trim();
}
export function importHash(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value))
    throw new ContractValidationError();
  return value;
}
export function importInteger(
  value: unknown,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > max
  )
    throw new ContractValidationError();
  return value;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max)
    throw new ContractValidationError();
  return value;
}
function fileReference(value: unknown) {
  const reference = importString(value);
  if (
    /^(?:[/\\]|[a-zA-Z]:[/\\])/u.test(reference) ||
    reference.split(/[/\\]/u).some((v) => v === "." || v === "..")
  )
    throw new ContractValidationError();
  return reference;
}
export function parseIntakeCreate(value: unknown) {
  const r = importObject(
    value,
    ["format", "source", "scope"],
    [
      "import_user_tags",
      "file_name",
      "metadata_only",
      "folder_ids",
      "path_folders",
    ],
  );
  if (
    r.import_user_tags !== undefined &&
    typeof r.import_user_tags !== "boolean"
  )
    throw new ContractValidationError();
  if (r.metadata_only !== undefined && typeof r.metadata_only !== "boolean")
    throw new ContractValidationError();
  if (r.path_folders !== undefined && typeof r.path_folders !== "boolean")
    throw new ContractValidationError();
  const folder_ids =
    r.folder_ids === undefined
      ? []
      : [
          ...new Set(
            array(r.folder_ids, INTAKE_LIMITS.folder_ids).map(parseAssetId),
          ),
        ];
  let source: {
    system: string;
    library_id: string;
    identity: "global" | "local";
    name: string;
  } | null = null;
  if (r.source !== null) {
    const l = importObject(r.source, [
      "system",
      "library_id",
      "identity",
      "name",
    ]);
    if (!["global", "local"].includes(String(l.identity)))
      throw new ContractValidationError();
    const system = importString(l.system, 64);
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(system))
      throw new ContractValidationError();
    source = {
      system,
      library_id: importString(l.library_id),
      identity: l.identity as "global" | "local",
      name: importString(l.name, 1024),
    };
  }
  const format = importString(r.format, 64);
  const metadata_only = r.metadata_only === true;
  const path_folders = r.path_folders === true;
  return {
    format,
    source,
    scope: importString(r.scope, 8192),
    file_name:
      r.file_name === undefined || r.file_name === null
        ? null
        : importString(r.file_name, 1024),
    import_user_tags: r.import_user_tags !== false,
    metadata_only,
    folder_ids,
    path_folders,
  };
}
export function parseIntakeData(value: unknown): IntakeData {
  const r = importObject(value, ["records"], ["groups", "excluded"]);
  const groups = array(r.groups ?? [], INTAKE_LIMITS.groups).map((value) => {
    const g = importObject(value, [
      "external_id",
      "parent_external_id",
      "name",
    ]);
    return {
      external_id: importString(g.external_id),
      parent_external_id:
        g.parent_external_id === null
          ? null
          : importString(g.parent_external_id),
      name: importString(g.name, 4096),
    };
  });
  const excluded = array(r.excluded ?? [], 128).map((value) => {
    const e = importObject(value, ["kind", "count"]);
    const kind = importString(e.kind, 64);
    if (!/^[a-z][a-z0-9-]*$/u.test(kind)) throw new ContractValidationError();
    return { kind, count: importInteger(e.count) };
  });
  const records = array(r.records, INTAKE_LIMITS.records).map((value) => {
    const v = importObject(
      value,
      ["external_id", "metadata"],
      [
        "source_type",
        "groups",
        "user_tags",
        "files",
        "links",
        "notes",
        "annotations",
      ],
    );
    const files = array(v.files ?? [], 500).map((value) => {
      const f = importObject(
        value,
        ["external_id", "file_name", "media_type", "preferred"],
        ["size_bytes", "sha256"],
      );
      if (typeof f.preferred !== "boolean") throw new ContractValidationError();
      const file_name = importString(f.file_name);
      if (/[/\\]/u.test(file_name) || file_name === "." || file_name === "..")
        throw new ContractValidationError();
      return {
        external_id: fileReference(f.external_id),
        file_name,
        media_type: importString(f.media_type, 128),
        preferred: f.preferred,
        size_bytes:
          f.size_bytes === null || f.size_bytes === undefined
            ? null
            : importInteger(f.size_bytes),
        sha256:
          f.sha256 === null || f.sha256 === undefined
            ? null
            : importHash(f.sha256),
      };
    });
    if (files.filter((f) => f.preferred).length > 1)
      throw new ContractValidationError();
    const annotations = array(v.annotations ?? [], 10000).map((value) => {
      const a = importObject(
        value,
        ["external_id", "file_external_id", "kind"],
        ["quote", "note", "color", "page_index", "coordinate_space", "rects"],
      );
      if (
        !["highlight", "underline", "region", "note", "text", "ink"].includes(
          String(a.kind),
        ) ||
        (a.quote !== undefined && typeof a.quote !== "string") ||
        (a.note !== undefined && typeof a.note !== "string") ||
        (a.coordinate_space !== undefined &&
          !["pdf-bottom-left", "normalized-top-left"].includes(
            String(a.coordinate_space),
          ))
      )
        throw new ContractValidationError();
      const rects = array(a.rects ?? [], 128).map((rect) => {
        const v = array(rect, 4);
        if (
          v.length !== 4 ||
          v.some((n) => typeof n !== "number" || !Number.isFinite(n))
        )
          throw new ContractValidationError();
        return v as [number, number, number, number];
      });
      return {
        external_id: importString(a.external_id),
        file_external_id: importString(a.file_external_id),
        kind: a.kind as IntakeAnnotation["kind"],
        quote: (a.quote ?? "") as string,
        note: (a.note ?? "") as string,
        color:
          a.color === null || a.color === undefined
            ? null
            : importString(a.color, 64),
        page_index:
          a.page_index === null || a.page_index === undefined
            ? null
            : importInteger(a.page_index),
        coordinate_space: (a.coordinate_space ??
          "pdf-bottom-left") as IntakeAnnotation["coordinate_space"],
        rects,
      };
    });
    const links: IntakeLink[] =
      v.links === undefined
        ? []
        : array(v.links, 500).map((value) => {
            const l = importObject(value, ["external_id", "url"], ["label"]);
            if (typeof l.url !== "string") throw new ContractValidationError();
            const url = validateAttachmentUrl(l.url);
            if (!url) throw new ContractValidationError();
            const label =
              l.label === undefined || l.label === null
                ? null
                : importString(l.label, 255);
            return {
              external_id: importString(l.external_id),
              url,
              label,
            };
          });
    const notes: IntakeNote[] =
      v.notes === undefined
        ? []
        : array(v.notes, 500).map((value) => {
            const n = importObject(
              value,
              ["external_id", "markdown"],
              ["title"],
            );
            if (
              typeof n.markdown !== "string" ||
              n.markdown.length > NOTE_LIMITS.body
            )
              throw new ContractValidationError();
            const title =
              n.title === undefined || n.title === null
                ? null
                : importString(n.title, NOTE_LIMITS.title);
            return {
              external_id: importString(n.external_id),
              markdown: n.markdown,
              title,
            };
          });
    return {
      external_id: importString(v.external_id),
      metadata: parseLiteratureMetadata(v.metadata),
      source_type:
        v.source_type === null || v.source_type === undefined
          ? null
          : importString(v.source_type, 128),
      groups: array(v.groups ?? [], 1000).map((v) => importString(v)),
      user_tags: array(v.user_tags ?? [], 1000).map((v) =>
        importString(v, 4096),
      ),
      files,
      ...(v.links !== undefined ? { links } : {}),
      ...(v.notes !== undefined ? { notes } : {}),
      annotations,
    };
  });
  return { records, groups, excluded };
}

/** Implemented intake routes, explicitly registered by their owning adapters. */
export const INTAKE_HTTP_ENDPOINTS = [
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/withdrawal",
    "withdrawal-read",
    "{}",
    "{batch,withdrawal:IntakeWithdrawalReport|null}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/restore/preview",
    "restore-preview",
    "{}",
    "{batch,restore:IntakeRestorePreview}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/withdrawal/preview",
    "withdrawal-preview",
    "{}",
    "{batch,withdrawal:IntakeWithdrawalPreview}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/withdraw",
    "withdraw",
    "{}",
    "{batch,withdrawal:IntakeWithdrawalReport}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/restore",
    "restore",
    "{}",
    "{batch,restoration:IntakeWithdrawalReport}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/file-items",
    "file-items",
    "raw PDF; X-Sciretriever-File-Name; optional X-Sciretriever-Relative-Path",
    "{item:IntakeBatchItem}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/preview/cancel",
    "preview-cancel",
    "{}",
    "{batch:IntakeBatch,recognition:IntakeRecognitionProgress}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/items",
    "items",
    "{cursor?:UUID|null,limit?:1..200,needs?:unpaired|null}",
    "{items:IntakeBatchItem[],next_cursor:string|null}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/items/:item_id/status",
    "item-status",
    "{}",
    "{item:IntakeBatchItem}",
  ],
  ["POST", "/api/v1/intake/account", "account", "{}", "IntakeAccountResult"],
  [
    "POST",
    "/api/v1/intake/folders",
    "folders",
    "{}",
    "{items:[{folder_id,parent_id,name,position}]}",
  ],
  [
    "POST",
    "/api/v1/intake/literatures/:literature_id/pdf",
    "supplement",
    "raw PDF; X-Sciretriever-File-Name: percent-encoded UTF-8",
    "{batch_id,file:IntakeFileStatus}",
  ],
  [
    "GET",
    "/api/v1/intake/instructions",
    "instructions",
    "",
    "Interface reference",
  ],
  [
    "GET",
    "/api/v1/intake/agent-guide",
    "agent-guide",
    "",
    "Markdown attachment",
  ],
  ["GET", "/api/v1/intake/skill", "skill", "", "ZIP attachment"],
  ["GET", "/api/v1/intake/extension", "extension", "", "ZIP attachment"],
  [
    "POST",
    "/api/v1/intake/batches",
    "create",
    "{format,source:null|{system,library_id,identity:global|local,name},scope,import_user_tags?:boolean,file_name?:string|null,metadata_only?:boolean,folder_ids?:UUID[],path_folders?:boolean}",
    "{batch:IntakeBatch}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/list",
    "list",
    "{cursor?:batch_id|null,limit?:1..200,states?:IntakeBatchState[]}",
    "{items:IntakeBatch[],next_cursor:string|null}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/status",
    "status",
    "{}",
    "{batch:IntakeBatch}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/data",
    "data",
    "{sequence:0..1023,data:IntakeData|string}",
    "{batch:IntakeBatch}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/preview",
    "preview",
    "{}",
    "{batch:IntakeBatch,estimated:true,summary:IntakeSummary,recognition:IntakeRecognitionProgress}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/files",
    "files",
    "{cursor?:file_id|null,limit?:1..200,pending?:boolean}",
    "{items:IntakeFileStatus[],next_cursor:string|null}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/files/:file_id/hash",
    "hash",
    "{sha256}",
    "{file:IntakeFileStatus}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/files/:file_id/bytes",
    "bytes",
    "raw application/pdf or application/octet-stream",
    "{file:IntakeFileStatus}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/finish",
    "finish",
    "{}",
    "{batch:IntakeBatch}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/cancel",
    "cancel",
    "{}",
    "{batch:IntakeBatch}",
  ],
  [
    "POST",
    "/api/v1/intake/batches/:batch_id/report",
    "report",
    "{cursor?:sequence:record_index|null,limit?:1..200}",
    "{batch:IntakeBatch,estimated:false,summary:IntakeSummary,items:IntakeItemResult[],next_cursor:string|null}",
  ],
  [
    "POST",
    "/api/v1/intake/pages/preview",
    "page-preview",
    "{page:WebPageData}",
    "IntakePagePreview",
  ],
  [
    "POST",
    "/api/v1/intake/pages/save",
    "page-save",
    "{request_id,page:WebPageData,folder_ids?:UUID[],file?:IntakePageFile|null}",
    "IntakePageResult",
  ],
] as const;
export const INTAKE_ERROR_STATUSES = {
  "intake-input-invalid": 400,
  "intake-item-empty": 400,
  "intake-format-unsupported": 400,
  "intake-local-identity-required": 400,
  "intake-data-conflict": 400,
  "intake-group-missing": 400,
  "intake-group-cycle": 400,
  "intake-group-depth": 400,
  "intake-folder-target-missing": 400,
  "intake-path-folders-parent": 400,
  "intake-file-hash-mismatch": 400,
  "intake-file-size-mismatch": 400,
  "intake-upload-cancelled": 400,
  "intake-key-required": 403,
  "intake-batch-missing": 404,
  "intake-item-missing": 404,
  "intake-file-missing": 404,
  "intake-literature-missing": 404,
  "intake-source-busy": 409,
  "intake-batch-state": 409,
  "intake-data-changed": 409,
  "intake-metadata-pending": 409,
  "intake-file-hash-required": 409,
  "intake-file-upload-required": 409,
  "intake-file-conflict": 409,
  "intake-source-stale": 409,
  "intake-request-conflict": 409,
  "intake-identity-conflict": 409,
  "intake-batch-busy": 409,
  "intake-request-too-large": 413,
  "intake-batch-limit": 413,
  "intake-lookup-too-many": 413,
  "intake-pdf-invalid": 422,
  "intake-disk-space": 507,
  "storage-space-low": 507,
  "attachment-empty": 400,
  "attachment-limit": 409,
  "attachment-requires-collected": 409,
  "attachment-too-large": 413,
  "intake-disk-unavailable": 503,
  "intake-unavailable": 503,
  "intake-closed": 503,
} as const;
export type IntakeErrorCode = keyof typeof INTAKE_ERROR_STATUSES;
export type IntakeDisposition = IntakeItemResult["disposition"];
export const INTAKE_RECOGNITION_REASONS = ["no-metadata-source"] as const;
export type IntakeRecognitionReason =
  (typeof INTAKE_RECOGNITION_REASONS)[number];
export interface IntakeRecognition {
  readonly state:
    | "pending"
    | "recognized"
    | "candidates"
    | "unrecognized"
    | "cancelled";
  readonly step: 1 | 2 | 3 | 4 | null;
  readonly literature_id: LiteratureId | null;
  /**
   * Why nothing was looked up: `no-metadata-source` when no bibliographic
   * source is configured, so recognition could not ask any. Absent otherwise.
   */
  readonly reason?: IntakeRecognitionReason;
  readonly candidates: readonly {
    readonly candidate_id: string;
    readonly title: string | null;
    readonly authors: LiteratureMetadata["authors"];
    readonly publication_year: number | null;
    readonly identifiers: LiteratureMetadata["identifiers"];
    readonly source_name: string;
    readonly similarity: number;
  }[];
}
export interface IntakeBatchItem {
  readonly item_id: string;
  readonly origin: "data" | "file" | "page";
  readonly sequence: number | null;
  readonly record_index: number | null;
  readonly external_id: string | null;
  readonly title: string | null;
  readonly file_name: string | null;
  readonly recognition: IntakeRecognition | null;
  readonly possible_duplicates: readonly {
    readonly literature_id: LiteratureId;
    readonly title: string | null;
    readonly first_author: string | null;
    readonly publication_year: number | null;
    readonly similarity: number;
  }[];
  readonly unpaired: boolean;
  readonly disposition: IntakeDisposition | null;
  /** Items of a `lookup` batch while it is not finished; absent otherwise. */
  readonly lookup?: IntakeLookupItem;
  /** Reference-added single-item batches only: originating paper and reference. */
  readonly source?: IntakeReferenceSource;
  /** A file item refused on receipt: pdf-invalid, encrypted-pdf or non-pdf-file. */
  readonly reason?: string;
}
