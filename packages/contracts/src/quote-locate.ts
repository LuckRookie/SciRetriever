import {
  ContractValidationError,
  DOCUMENT_SLICE_TEXTS,
  LAYERS_FORMATS,
  LAYERS_OUTLINE_DEFAULT_LIMIT,
  LAYERS_OUTLINE_MAX_LIMIT,
  LAYERS_PARTS,
  isTranslationLanguage,
  parseAssetId,
  type DocumentLayersRequest,
  type DocumentReadingRef,
  type DocumentSliceText,
  type LayersFormat,
  type LayersPart,
  type MarkDocumentAnchor,
  type StructureReference,
  type TextLevel,
} from "./index.js";
import { MARK_LIMITS } from "./marks.js";

export const DOCUMENT_REFERENCE_TEXTS_DEFAULT_LIMIT = 50;
export const DOCUMENT_REFERENCE_TEXTS_MAX_LIMIT = 200;

export type LayersOverviewDetail = "full" | "brief";

function parseLayersDetail(value: unknown): LayersOverviewDetail | undefined {
  if (value === undefined) return undefined;
  if (value !== "full" && value !== "brief")
    fail("detail", "expected 'full' or 'brief'");
  return value;
}

export function parseDocumentLayersRequest(
  value: unknown,
): DocumentLayersRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("$", "must be an object");
  const r = value as Record<string, unknown>;
  const required = ["document_version_id", "part"];
  const allowed = new Set([
    ...required,
    "text",
    "format",
    "limit",
    "cursor",
    "target_language",
    "detail",
  ]);
  const missing = required.filter((k) => !Object.hasOwn(r, k));
  const extra = Object.keys(r).filter((k) => !allowed.has(k));
  if (missing.length > 0 || extra.length > 0) {
    const fields = [
      ...missing.map((path) => ({ path, reason: "required" })),
      ...extra.map((path) => ({ path, reason: "unknown field" })),
    ];
    throw new ContractValidationError(
      fields.map((f) => f.path),
      fields,
    );
  }
  const part = r.part as LayersPart;
  if (!LAYERS_PARTS.includes(part))
    fail("part", `expected one of: ${LAYERS_PARTS.join(", ")}`);
  const text = (r.text ?? "original") as DocumentSliceText;
  const format = (r.format ?? "json") as LayersFormat;
  if (!DOCUMENT_SLICE_TEXTS.includes(text))
    fail("text", `expected one of: ${DOCUMENT_SLICE_TEXTS.join(", ")}`);
  if (!LAYERS_FORMATS.includes(format))
    fail("format", `expected one of: ${LAYERS_FORMATS.join(", ")}`);
  const limitRaw = r.limit ?? LAYERS_OUTLINE_DEFAULT_LIMIT;
  if (
    typeof limitRaw !== "number" ||
    !Number.isSafeInteger(limitRaw) ||
    limitRaw < 1 ||
    limitRaw > LAYERS_OUTLINE_MAX_LIMIT
  )
    fail("limit", `expected integer in 1..${LAYERS_OUTLINE_MAX_LIMIT}`);
  const nextRaw = r.cursor ?? null;
  if (
    nextRaw !== null &&
    (typeof nextRaw !== "string" ||
      nextRaw.length > 1024 ||
      !/^[A-Za-z0-9_-]+$/u.test(nextRaw))
  )
    fail("cursor", "expected opaque cursor string or null");
  if (part === "overview" && nextRaw !== null)
    fail("cursor", "must be null when part is overview");
  const language = Object.hasOwn(r, "target_language")
    ? r.target_language
    : undefined;
  if (language !== undefined && !isTranslationLanguage(language))
    fail("target_language", "unsupported translation language");
  let documentVersionId: string;
  try {
    documentVersionId = String(parseAssetId(r.document_version_id));
  } catch {
    fail("document_version_id", "expected uuid");
  }
  const detail = Object.hasOwn(r, "detail")
    ? parseLayersDetail(r.detail)
    : undefined;
  return Object.freeze({
    document_version_id: documentVersionId,
    part,
    text,
    format,
    limit: limitRaw,
    cursor: nextRaw,
    ...(language !== undefined ? { target_language: language } : {}),
    ...(detail !== undefined ? { detail } : {}),
  });
}

export interface DocumentLocateRequest {
  readonly document_version_id: string;
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
}

export interface DocumentLocateMatch {
  readonly start_utf8: number;
  readonly end_utf8: number;
  readonly matched_text: string;
  readonly exact: boolean;
  readonly prefix_context: string;
  readonly suffix_context: string;
  readonly sentence: string;
  readonly segment_ids: readonly string[];
  readonly section_title: string | null;
  readonly document: MarkDocumentAnchor;
}

export interface DocumentLocateClosest {
  readonly start_utf8: number;
  readonly end_utf8: number;
  readonly snippet: string;
  readonly similarity: number;
}

export interface DocumentLocateResult {
  readonly document: DocumentReadingRef;
  readonly document_version_id: string;
  readonly text_level: TextLevel;
  readonly matches: readonly DocumentLocateMatch[];
  readonly total_matches: number;
  readonly ambiguous: boolean;
  readonly truncated?: boolean;
  readonly closest: DocumentLocateClosest | null;
}

export interface DocumentReferenceTextsPageRequest {
  readonly document_version_id: string;
  readonly annotation_id: string | null;
  readonly limit: number;
  readonly cursor: string | null;
}

export interface DocumentReferenceTextsPageResult {
  readonly document_version_id: string;
  readonly annotation_id: string;
  readonly manual_revision: number;
  readonly items: readonly StructureReference[];
  readonly total: number;
  readonly next_cursor: string | null;
}

export interface MarkQuoteCandidate {
  readonly start_utf8: number;
  readonly end_utf8: number;
  readonly matched_text: string;
  readonly prefix_context: string;
  readonly suffix_context: string;
  readonly sentence: string;
  readonly document: MarkDocumentAnchor;
}

export interface MarkCreateAmbiguousResult {
  readonly created: false;
  readonly ambiguous: true;
  readonly document_version_id: string;
  readonly total_matches: number;
  readonly truncated?: boolean;
  readonly candidates: readonly MarkQuoteCandidate[];
}

const HASH = /^[a-f0-9]{64}$/u;
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

function fail(path: string, reason: string): never {
  throw new ContractValidationError([path], [{ path, reason }]);
}

function record(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("$", "must be an object");
  const r = value as Record<string, unknown>;
  const unexpected = Object.keys(r).filter((k) => !allowed.includes(k));
  if (unexpected.length > 0)
    throw new ContractValidationError(
      unexpected,
      unexpected.map((path) => ({ path, reason: "unexpected field" })),
    );
  return r;
}

function quoteText(
  value: unknown,
  field: string,
  max: number,
  required: boolean,
): string {
  if (value === undefined && !required) return "";
  if (
    typeof value !== "string" ||
    value.length > max ||
    DISALLOWED_CONTROL.test(value)
  )
    fail(field, `must be a string of at most ${max} characters`);
  const normalized = value.normalize("NFC");
  if (required && !normalized.trim()) fail(field, "must be a non-empty string");
  return normalized;
}

export function parseDocumentLocateRequest(
  value: unknown,
): DocumentLocateRequest {
  const r = record(value, ["document_version_id", "quote", "prefix", "suffix"]);
  if (!Object.hasOwn(r, "document_version_id"))
    fail("document_version_id", "missing required field");
  if (!Object.hasOwn(r, "quote")) fail("quote", "missing required field");
  let document_version_id: string;
  try {
    document_version_id = String(parseAssetId(r.document_version_id));
  } catch {
    fail("document_version_id", "must be a valid uuid");
  }
  return Object.freeze({
    document_version_id,
    quote: quoteText(r.quote, "quote", MARK_LIMITS.quote, true),
    prefix: quoteText(r.prefix, "prefix", MARK_LIMITS.context, false),
    suffix: quoteText(r.suffix, "suffix", MARK_LIMITS.context, false),
  });
}

export function parseDocumentReferenceTextsPageRequest(
  value: unknown,
): DocumentReferenceTextsPageRequest {
  const r = record(value, [
    "document_version_id",
    "annotation_id",
    "limit",
    "cursor",
  ]);
  if (!Object.hasOwn(r, "document_version_id"))
    fail("document_version_id", "missing required field");
  let document_version_id: string;
  try {
    document_version_id = String(parseAssetId(r.document_version_id));
  } catch {
    fail("document_version_id", "must be a valid uuid");
  }
  const annotation_id =
    r.annotation_id === undefined || r.annotation_id === null
      ? null
      : typeof r.annotation_id === "string" && HASH.test(r.annotation_id)
        ? r.annotation_id
        : fail("annotation_id", "must be a 64-char hex digest or null");
  const limitRaw =
    r.limit === undefined ? DOCUMENT_REFERENCE_TEXTS_DEFAULT_LIMIT : r.limit;
  if (
    !Number.isSafeInteger(limitRaw) ||
    (limitRaw as number) < 1 ||
    (limitRaw as number) > DOCUMENT_REFERENCE_TEXTS_MAX_LIMIT
  )
    fail(
      "limit",
      `must be an integer between 1 and ${DOCUMENT_REFERENCE_TEXTS_MAX_LIMIT}`,
    );
  const cursor =
    r.cursor === undefined || r.cursor === null
      ? null
      : typeof r.cursor === "string" &&
          r.cursor.length > 0 &&
          r.cursor.length <= 1024 &&
          /^[A-Za-z0-9_-]+$/u.test(r.cursor)
        ? r.cursor
        : fail("cursor", "must be a valid cursor string or null");
  return Object.freeze({
    document_version_id,
    annotation_id,
    limit: limitRaw as number,
    cursor,
  });
}
