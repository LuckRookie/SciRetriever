import {
  DOCUMENT_LAYERS_SCHEMA,
  DOCUMENT_LOCATE_SCHEMA,
  LAYERS_OUTLINE_DEFAULT_LIMIT,
} from "./document-read-schema.js";
import {
  ContractValidationError,
  parseAssetId,
  type DocumentLayersRequest,
  type DocumentReadingRef,
  type MarkDocumentAnchor,
  type StructureReference,
  type TextLevel,
} from "./index.js";
import { parseSchema } from "./schema.js";

export const DOCUMENT_REFERENCE_TEXTS_DEFAULT_LIMIT = 50;
export const DOCUMENT_REFERENCE_TEXTS_MAX_LIMIT = 200;

export type LayersOverviewDetail = "full" | "brief";

export function parseDocumentLayersRequest(
  value: unknown,
): DocumentLayersRequest {
  const parsed = parseSchema(DOCUMENT_LAYERS_SCHEMA, value);
  return Object.freeze({
    document_version_id: parsed.document_version_id,
    part: parsed.part,
    text: parsed.text ?? "original",
    format: parsed.format ?? "json",
    limit: parsed.limit ?? LAYERS_OUTLINE_DEFAULT_LIMIT,
    cursor: parsed.cursor ?? null,
    ...(parsed.target_language !== undefined
      ? { target_language: parsed.target_language }
      : {}),
    ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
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

export function parseDocumentLocateRequest(
  value: unknown,
): DocumentLocateRequest {
  return parseSchema(DOCUMENT_LOCATE_SCHEMA, value);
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
