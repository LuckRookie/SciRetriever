import {
  ContractValidationError,
  parseDocumentLocateRequest,
  parseLiteratureId,
  type DocumentLocateResult,
} from "@sciretriever/contracts";
import { DocumentReadError } from "../document/read.js";
import { MarkError } from "../literature/marks.js";
import type { QueryApplication } from "../bootstrap/application.js";
import { operationRecord } from "./query-operations.js";

/** The service that answers each search operation. */
export const searchServices = (q: QueryApplication) => ({
  context: q.context,
  "knowledge-context": q.knowledgeContext,
  "unified-search": q.unifiedSearch,
  "search-evidence": q.unifiedSearch?.evidence,
  "search-evidence-passages": q.unifiedSearch?.evidence.passages,
});

/**
 * Resolve `literature_id` -> default readable `document_version_id` when a
 * `document_read` or `reference-texts` request passes `literature_id` directly.
 * Rejects passing both `literature_id` and `document_version_id`.
 */
export async function resolveDocumentTarget(
  q: QueryApplication,
  value: unknown,
): Promise<unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  if (!Object.hasOwn(raw, "literature_id")) return value;
  if (Object.hasOwn(raw, "document_version_id"))
    throw new ContractValidationError(
      ["literature_id", "document_version_id"],
      [
        {
          path: "literature_id",
          reason: "cannot specify both literature_id and document_version_id",
        },
      ],
    );
  const literatureId = parseLiteratureId(raw.literature_id);
  const detail = await q.query!.detail(literatureId);
  const versionId = detail.primary_pdf?.default_text?.document_version_id;
  if (!versionId) throw new DocumentReadError("document-missing");
  const { literature_id: _omitted, ...rest } = raw;
  void _omitted;
  return { ...rest, document_version_id: versionId };
}

/**
 * Read a literature detail record.
 * - HTTP (`defaultIncludeObservations = true`): returns full detail unchanged when `include` is omitted.
 * - MCP (`defaultIncludeObservations = false`): omits raw `metadata_observations` by default
 *   and reports `metadata_observations_count`; pass `include: ["observations"]` to include them.
 */
export async function readLiteratureQuery(
  q: QueryApplication,
  value: unknown,
  defaultIncludeObservations = true,
): Promise<unknown> {
  const r = operationRecord(value, ["literature_id"], ["include"]);
  let includeObservations = defaultIncludeObservations;
  if (r.include !== undefined) {
    if (
      !Array.isArray(r.include) ||
      r.include.some((item) => item !== "observations") ||
      new Set(r.include).size !== r.include.length
    )
      throw new ContractValidationError(
        ["include"],
        [
          {
            path: "include",
            reason: "must be an array of unique values from ['observations']",
          },
        ],
      );
    includeObservations = r.include.includes("observations");
  }
  const detail = await q.query!.detail(parseLiteratureId(r.literature_id));
  if (defaultIncludeObservations && r.include === undefined) return detail;
  const count = detail.metadata_observations.length;
  if (includeObservations)
    return { ...detail, metadata_observations_count: count };
  const { metadata_observations: _omitted, ...slim } = detail;
  void _omitted;
  return { ...slim, metadata_observations_count: count };
}

/**
 * Read parsed reference texts from structure annotation.
 * - MCP (`forcePaged = true`) always returns complete paged JSON items.
 * - HTTP defaults to paged JSON items and keeps the legacy byte-stream shape
 *   when `max_bytes` or `continuation` is explicitly supplied.
 */
export async function readReferenceTextsQuery(
  q: QueryApplication,
  value: unknown,
  signal: AbortSignal | undefined,
  forcePaged: boolean,
): Promise<unknown> {
  if (!q.annotationRead) throw new DocumentReadError("document-unsupported");
  const resolved = await resolveDocumentTarget(q, value);
  const raw =
    resolved && typeof resolved === "object" && !Array.isArray(resolved)
      ? (resolved as Record<string, unknown>)
      : null;
  if (
    !forcePaged &&
    raw &&
    (Object.hasOwn(raw, "max_bytes") || Object.hasOwn(raw, "continuation"))
  ) {
    const r = operationRecord(resolved, [
      "document_version_id",
      "annotation_id",
      "max_bytes",
      "continuation",
    ]);
    return q.annotationRead.read({ ...r, field: "references" }, signal);
  }
  return q.annotationRead.readReferencesPage(resolved, signal);
}

export async function locateDocumentQuery(
  q: QueryApplication,
  value: unknown,
  signal?: AbortSignal,
): Promise<DocumentLocateResult> {
  if (!q.documentRead) throw new DocumentReadError("document-unsupported");
  const resolved = await resolveDocumentTarget(q, value);
  const request = parseDocumentLocateRequest(resolved);
  return q.documentRead.locate(request, signal);
}

const DOCUMENT_READ_HTTP_KINDS: Readonly<Record<string, string>> = {
  "/api/v1/query/document-default": "default",
  "/api/v1/query/document-describe": "describe",
  "/api/v1/query/document-outline": "outline",
  "/api/v1/query/document-segments": "segments",
  "/api/v1/query/document-resources": "resources",
  "/api/v1/query/document-draft-differences": "draft-differences",
  "/api/v1/query/document-translation": "translation",
  "/api/v1/query/document-layers": "layers",
  "/api/v1/query/document-locate": "locate",
  "/api/v1/query/document-slice": "slice",
  "/api/v1/query/document-resource": "resource",
  "/api/v1/query/material-evidence": "material",
  "/api/v1/query/evidence-resolve": "evidence",
};

/** Map a document-read HTTP query route to its `document-*` operation suffix. */
export function documentReadKindFromPath(pathname: string): string {
  return DOCUMENT_READ_HTTP_KINDS[pathname] ?? "evidence";
}

/** Extra structured error fields returned on HTTP query/maintenance failures. */
export function extraHttpErrorDetails(
  error: unknown,
): Readonly<Record<string, unknown>> {
  return {
    ...(error instanceof DocumentReadError && error.details
      ? error.details
      : {}),
    ...(error instanceof MarkError && error.details ? error.details : {}),
    ...(error instanceof ContractValidationError && error.fields.length > 0
      ? { fields: error.fields }
      : {}),
  };
}
