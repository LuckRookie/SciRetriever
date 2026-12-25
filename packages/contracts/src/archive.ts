import type { TextLevel } from "./draft-document.js";
import type { LongDocumentInfo } from "./long-document.js";
import {
  canonicalJsonBytes,
  ContractValidationError,
  parseLiteratureId,
  parseTaskProgress,
  sha256,
  tagInteger,
  tagRecord,
  type TaskProgress,
} from "./index.js";
import { LIBRARY_QUERY_STUB_SCHEMA } from "./library-query-schema.js";
import {
  arr,
  discriminatedUnion,
  enumOf,
  lit,
  nullable,
  obj,
  str,
  uuid,
} from "./schema.js";
import {
  TRANSLATION_LANGUAGES,
  isTranslationLanguage,
  type TranslationLanguage,
} from "./translation.js";

/**
 * Archive lane 1 steps (spec 6.5): once these finish on the main PDF, the
 * proofread full text is published, metadata and tags are in place, and the
 * paper releases its lane 1 slot to enter lane 2.
 */
export const ARCHIVE_LANE_1_STEPS = [
  "arrange",
  "proofread",
  "render",
  "metadata",
  "references",
  "tags",
] as const;
/**
 * Archive lane 2 steps (spec 6.5): reading layers, translation and chunk
 * alignment, run serially per paper after lane 1 in a separate bounded lane.
 */
export const ARCHIVE_LANE_2_STEPS = ["layers", "translate", "align"] as const;
/**
 * The archive steps in canonical two-lane order (spec 6.5, revising ADR 0074
 * section 5): lane 1 (`arrange` through `tags`) followed by lane 2
 * (`layers`, `translate`, `align`). Dependencies in spec 6.8 are unchanged.
 */
export const ARCHIVE_STEPS = [
  ...ARCHIVE_LANE_1_STEPS,
  ...ARCHIVE_LANE_2_STEPS,
] as const;
export type ArchiveStep = (typeof ARCHIVE_STEPS)[number];

/** True when a durable job selector contains at least one full build-archive operation (excluding translate-only). */
export function isArchiveBuildTaskSelector(selector: unknown): boolean {
  if (!selector || typeof selector !== "object" || Array.isArray(selector))
    return false;
  const r = selector as { schema_version?: unknown; request?: unknown };
  if (
    r.schema_version !== 3 ||
    !r.request ||
    typeof r.request !== "object" ||
    Array.isArray(r.request)
  )
    return false;
  const ops = (r.request as { operations?: unknown }).operations;
  return (
    Array.isArray(ops) &&
    ops.some(
      (op) =>
        op !== null &&
        typeof op === "object" &&
        !Array.isArray(op) &&
        (op as { operation?: unknown }).operation === "build-archive" &&
        !(op as { request?: { translate_only?: unknown } }).request
          ?.translate_only,
    )
  );
}
/** What a parsing task also does with every paper (spec 9.11). */
export interface TaskTranslation {
  readonly target_language: TranslationLanguage;
}
export function parseTaskTranslationRequest(value: unknown): TaskTranslation {
  const r = value as Record<string, unknown> | null;
  if (
    !r ||
    typeof r !== "object" ||
    Object.keys(r).join() !== "target_language" ||
    !isTranslationLanguage(r.target_language)
  )
    throw new ContractValidationError();
  return Object.freeze({ target_language: r.target_language });
}
/** The language a task that parses also translates into (spec 9.11), or null. */
export function parseTaskTranslation(
  selector: unknown,
): TranslationLanguage | null {
  const s = selector as {
    readonly goal?: unknown;
    readonly translate?: { readonly target_language?: unknown };
  } | null;
  const language = s?.goal === "parser" && s.translate?.target_language;
  return isTranslationLanguage(language) ? language : null;
}
/**
 * Build a validated TaskProgress shared by task list and task detail projections.
 * Includes `published` only for full archive build tasks (excluding
 * translate-only) and, with `translated`, for tasks that parse and translate.
 */
export function projectTaskProgress(
  selector: unknown,
  counts: {
    readonly total: number;
    readonly done: number;
    readonly published: number;
    readonly translated: number;
  },
): TaskProgress {
  if (parseTaskTranslation(selector)) return parseTaskProgress(counts);
  return parseTaskProgress(
    isArchiveBuildTaskSelector(selector)
      ? { total: counts.total, done: counts.done, published: counts.published }
      : { total: counts.total, done: counts.done },
  );
}
/**
 * The step record of an on-request translation into a language other than
 * the library default (ADR 0072, spec 9.6.1): `translate-` and the language
 * code in lower case (`translate-ja`, `translate-zh-hant`), since a step name
 * holds only lower-case letters and hyphens. The library default's
 * translation stays in `translate`.
 */
export type ArchiveTranslationStep = `translate-${string}`;
/** The step record for a translation into `language`. */
export function archiveTranslationStep(
  language: TranslationLanguage,
  libraryDefault: TranslationLanguage,
): "translate" | ArchiveTranslationStep {
  return language === libraryDefault
    ? "translate"
    : `translate-${language.toLowerCase()}`;
}
/** The language of a `translate-<code>` step record, or null. */
export function archiveTranslationStepLanguage(
  step: unknown,
): TranslationLanguage | null {
  return (
    TRANSLATION_LANGUAGES.find(
      (l) => step === `translate-${l.code.toLowerCase()}`,
    )?.code ?? null
  );
}
export function isArchiveTranslationStep(
  step: unknown,
): step is ArchiveTranslationStep {
  return archiveTranslationStepLanguage(step) !== null;
}
/**
 * The step record of an on-request alignment into a language other than the
 * library default (ADR 0076, spec 9.9): `align-` and the language code in
 * lower case (`align-ja`, `align-zh-hant`). The library default stays `align`.
 */
export type ArchiveAlignmentStep = `align-${string}`;
/** The step record for aligning a translation in `language`. */
export function archiveAlignmentStep(
  language: TranslationLanguage,
  libraryDefault: TranslationLanguage,
): "align" | ArchiveAlignmentStep {
  return language === libraryDefault
    ? "align"
    : `align-${language.toLowerCase()}`;
}
/** The language of an `align-<code>` step record, or null. */
export function archiveAlignmentStepLanguage(
  step: unknown,
): TranslationLanguage | null {
  return (
    TRANSLATION_LANGUAGES.find((l) => step === `align-${l.code.toLowerCase()}`)
      ?.code ?? null
  );
}
export function isArchiveAlignmentStep(
  step: unknown,
): step is ArchiveAlignmentStep {
  return archiveAlignmentStepLanguage(step) !== null;
}
export type ArchiveMode = "full" | "legacy-vlm-markdown";
export type ArchiveStepStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "unavailable";
export interface ArchiveBuildRequest {
  readonly schema_version: 2;
  readonly retry_page_indexes: readonly number[] | null;
  readonly literature_id: string;
  readonly mode: ArchiveMode;
  readonly from_step: ArchiveStep | null;
  /**
   * Run only the `translate` step, into this language (ADR 0072, document
   * spec 9.6.1): the on-request translation of one paper. Absent for a
   * normal build.
   */
  readonly translate_only?: TranslationLanguage;
}
export interface ArchiveStepReceipt {
  readonly schema_version?: 2;
  readonly run_id?: string;
  readonly attempt_id?: string;
  readonly usage?: import("./archive-text.js").ArchiveModelUsage;
  readonly stop?: import("./archive-text.js").ArchiveTextStop | null;
  readonly output_ids?: {
    readonly arrangement_id: string | null;
    readonly proofread_id: string | null;
    readonly document_version_id: string | null;
    readonly annotation_id: string | null;
  };
  readonly pages?: {
    readonly unreviewed?: number;
    readonly required: number;
    readonly accepted: number;
    readonly reused: number;
    readonly pending: number;
    readonly failed: number;
  } | null;
  readonly literature_id: string;
  readonly asset_id: string;
  readonly step:
    | ArchiveStep
    | ArchiveTranslationStep
    | ArchiveAlignmentStep
    | "document"
    | "structure";
  readonly status: ArchiveStepStatus;
  readonly input_sha256: string;
  readonly output: Readonly<Record<string, unknown>>;
  readonly reason: string | null;
  readonly elapsed_ms: number;
  readonly calls: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
}
export interface ArchivePart {
  readonly draft_facts?: import("./draft-facts.js").DraftFacts | null;
  readonly text_level?: TextLevel | null;
  readonly long_document?: LongDocumentInfo | null;
  readonly format?: "arranged-v2" | "legacy-v1" | "not-built";
  readonly legacy_steps?: readonly ArchiveStepReceipt[];
  readonly asset_id: string;
  readonly asset_sha256: string;
  readonly part: "main" | "supplementary";
  readonly raw_profiles: readonly string[];
  readonly proofread_id: string | null;
  readonly proofread_complete: boolean;
  readonly document_version_id: string | null;
  readonly structure_annotation_id: string | null;
  readonly structure_satisfied: boolean;
  readonly content_version: string | null;
  readonly steps: readonly ArchiveStepReceipt[];
}
export interface ArchiveIssue {
  readonly issue_id: string;
  readonly literature_id: string;
  readonly asset_id: string;
  readonly part: "main" | "supplementary";
  readonly step:
    | "parse"
    | ArchiveStep
    | ArchiveTranslationStep
    | ArchiveAlignmentStep
    | "document"
    | "structure";
  readonly reason: string;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly skipped_steps: readonly string[];
  readonly affects_readiness: boolean;
  readonly resolution: "acknowledge" | "continue" | "skip" | "cancel" | null;
}
export interface ArchiveIssueCount {
  readonly total_count: number;
}

/** One real working interval of a step inside a task run (spec 07 task-run). */
export interface TaskRunStepInterval {
  readonly started_at: string;
  readonly ended_at: string | null;
}

/** Page counts reported for a running per-page step in task-run `active`. */
export interface TaskRunActiveStepPages {
  readonly unreviewed?: number;
  readonly required: number;
  readonly accepted: number;
  readonly reused?: number;
  readonly failed?: number;
  readonly pending?: number;
}

/** One running step of a target named in task-run first-page `active.items`. */
export interface TaskRunActiveStep {
  readonly step: string;
  readonly pages?: TaskRunActiveStepPages | null;
}

/** One active target summary in task-run first-page `active.items`. */
export interface TaskRunActiveItem {
  readonly target_id: string;
  readonly literature_id: string;
  readonly title: string | null;
  readonly step: string;
  readonly started_at: string;
  readonly pages: TaskRunActiveStepPages | null;
  readonly steps: readonly TaskRunActiveStep[];
}

/** Task-wide summary of targets currently running in task-run first page. */
export interface TaskRunActiveSummary {
  readonly count: number;
  readonly items: readonly TaskRunActiveItem[];
}

export function parseArchiveIssueCount(value: unknown): ArchiveIssueCount {
  const r = tagRecord(value, ["total_count"]);
  return { total_count: tagInteger(r.total_count) };
}

export interface ArchiveState {
  readonly draft_facts?: import("./draft-facts.js").DraftFacts | null;
  readonly text_level?: TextLevel | null;
  readonly long_document?: LongDocumentInfo | null;
  readonly literature_id: string;
  readonly mode: ArchiveMode;
  readonly started: boolean;
  readonly running: boolean;
  readonly lane2_running?: boolean;
  readonly parts: readonly ArchivePart[];
  readonly issues: readonly ArchiveIssue[];
  readonly article_kind: string | null;
  readonly metadata_missing: readonly string[];
  readonly tag_count: number;
  readonly description_version: string | null;
}
export interface ArchiveVersionEvent {
  readonly sequence: number;
  readonly kind: "content-version-changed" | "description-version-changed";
  readonly literature_id: string;
  readonly asset_id: string | null;
  readonly old_part: "main" | "supplementary" | null;
  readonly new_part: "main" | "supplementary" | null;
  readonly old_version: string | null;
  readonly new_version: string | null;
  readonly created_at: string;
}
export class ArchiveContractObsoleteError extends Error {
  readonly code = "archive-contract-obsolete";
  constructor() {
    super("archive contract obsolete");
  }
}
export type ArchiveBuildRequestV2 = ArchiveBuildRequest;
export function parseArchiveBuildRequest(value: unknown): ArchiveBuildRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContractValidationError();
  const r = value as Record<string, unknown>;
  if (
    r.schema_version !== 2 ||
    ["document", "structure"].includes(String(r.from_step))
  )
    throw new ArchiveContractObsoleteError();
  if (
    Object.keys(r).some(
      (k) =>
        ![
          "schema_version",
          "literature_id",
          "mode",
          "from_step",
          "retry_page_indexes",
          "translate_only",
        ].includes(k),
    ) ||
    (r.translate_only !== undefined &&
      (!isTranslationLanguage(r.translate_only) ||
        (r.from_step ?? null) !== null ||
        (r.retry_page_indexes ?? null) !== null)) ||
    (r.mode !== undefined &&
      !["full", "legacy-vlm-markdown"].includes(String(r.mode))) ||
    (r.from_step !== undefined &&
      r.from_step !== null &&
      !ARCHIVE_STEPS.includes(r.from_step as ArchiveStep))
  )
    throw new ContractValidationError();
  const retry = r.retry_page_indexes ?? null;
  if (
    retry !== null &&
    (!Array.isArray(retry) ||
      retry.length > 10000 ||
      retry.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 9999) ||
      new Set(retry).size !== retry.length ||
      r.from_step !== "proofread")
  )
    throw new ContractValidationError();
  return Object.freeze({
    schema_version: 2,
    retry_page_indexes: retry,
    literature_id: parseLiteratureId(r.literature_id),
    mode: (r.mode ?? "full") as ArchiveMode,
    from_step: (r.from_step ?? null) as ArchiveStep | null,
    ...(r.translate_only !== undefined
      ? { translate_only: r.translate_only as TranslationLanguage }
      : {}),
  });
}
export const ARCHIVE_MANAGE_TOOL_SCHEMA = discriminatedUnion("operation", [
  obj({
    operation: lit("build"),
    request: obj({
      schema_version: lit(2),
      selector: discriminatedUnion("kind", [
        obj({ kind: lit("literatures"), literature_ids: arr(uuid()) }),
        obj({ kind: lit("query"), query: LIBRARY_QUERY_STUB_SCHEMA }),
      ]),
      mode: enumOf(["full", "legacy-vlm-markdown"]),
      from_step: nullable(
        enumOf([...ARCHIVE_STEPS, "document", "structure"], {
          description: "document|structure obsolete",
        }),
      ),
      idempotency_key: str({ min: 1, max: 4096, noControl: "tag" }),
    }),
  }),
  obj({
    operation: lit("resume"),
    request: obj({ literature_id: uuid() }),
  }),
  obj({
    operation: lit("resolve"),
    request: obj({
      issue_ids: arr(str({ min: 1, max: 4096, noControl: "tag" }), {
        min: 1,
        max: 1000,
      }),
      resolution: enumOf(["redo", "acknowledge"]),
    }),
  }),
]);
export const archiveContentVersion = (
  document_version_id: string,
  structure_annotation_id: string,
) =>
  sha256(canonicalJsonBytes({ document_version_id, structure_annotation_id }));
export const draftArchiveContentVersion = (document_version_id: string) =>
  sha256(canonicalJsonBytes({ text_level: "draft", document_version_id }));
export const archiveDescriptionVersion = (
  metadata_revision: number,
  metadata_sha256: string,
  assignment_sha256: string | null,
) =>
  sha256(
    canonicalJsonBytes({
      metadata_revision,
      metadata_sha256,
      assignment_sha256,
    }),
  );
