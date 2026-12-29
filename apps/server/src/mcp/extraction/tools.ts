import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  DOCUMENT_READ_TOOL_SCHEMA,
  toJsonSchema,
} from "@sciretriever/contracts";

export const DOCUMENT_READ_OPERATIONS = [
  "describe",
  "outline",
  "layers",
  "slice",
  "locate",
] as const;

export const DOCUMENT_INSPECT_OPERATIONS = [
  "segments",
  "translation",
  "figures",
  "reference-texts",
  "parts",
  "corrections",
  "draft-differences",
  "parsing-status",
  "default",
  "resources",
  "resource",
  "evidence",
  "material",
] as const;

const text = { type: "string" };
const request = { type: "object" };
const object = (
  properties: Record<string, object>,
  required = Object.keys(properties),
) => ({
  type: "object" as const,
  properties,
  required,
  additionalProperties: false,
});
const hints = {
  read: { readOnlyHint: true, idempotentHint: true },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  again: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  destroy: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
  },
} as const;
const tool = (
  name: string,
  description: string,
  inputSchema: Tool["inputSchema"],
  does: keyof typeof hints = "read",
): Tool => ({
  ...{ name, description, inputSchema },
  annotations: { ...hints[does], openWorldHint: false },
});
/**
 * Delivering what a caller extracted by its own rules (ADR 0087 point 3), on the
 * server's own machine only. A candidate's evidence names segments with their
 * hashes, which nothing but `document_read` and `document_inspect` gives.
 */
export const EXTRACTION_QUERY_TOOLS: readonly Tool[] = [
  tool(
    "prepare_extraction",
    "Validate caller-owned extraction spec and freeze existing materials, including a readable default draft. Manifest document items carry text_level=draft|proofread; read their fixed segments and evidence with document_read for the same level and draft basis. request follows ExtractionPreparationRequest. Does not execute an extraction model or create a delivery operation.",
    object({ request: request }),
  ),
  tool(
    "read_extraction",
    "Read a saved extraction delivery operation.",
    object({ operation_id: text }),
  ),
  tool(
    "read_extraction_receipt",
    "Read a persisted delivery receipt; acceptance is protocol validation, not downstream scientific approval.",
    object({ receipt_id: text }),
  ),
  tool(
    "form_drafts_preview",
    "Preview missing or explicitly older-method drafts from existing current raw parses. Returns mutually exclusive paper counts plus process_parts (query selectors omit collection_scope -> collected only; pass collection_scope:'all' to add the pool; echoes effective collection_scope). Read-only: no PDF inspection, draft formation, parser, model or network.",
    object(
      {
        selector: request,
        include_older_method: { type: "boolean" },
      },
      ["selector"],
    ),
  ),
  tool(
    "document_read",
    "Read a parsed paper (read-only). Accepts document_version_id or literature_id (resolves default readable text and echoes document.document_version_id). Operations: describe (summary), outline (paged points), layers (overview = overview + section summaries; outline = paged points), slice, locate.",
    {
      type: "object",
      ...toJsonSchema(DOCUMENT_READ_TOOL_SCHEMA),
    } as Tool["inputSchema"],
  ),
  tool(
    "document_inspect",
    "Inspect lower-level document structures, translations, evidence, resources, and audit details on fixed document versions (draft|proofread). Operations: segments ({document_version_id, section_id, limit, cursor, annotation_id?, roles?}), translation ({document_version_id, section_id, limit, cursor, target_language?}), figures ({document_version_id, annotation_id, max_bytes, continuation}), reference-texts ({document_version_id|literature_id, annotation_id?, limit?, cursor?}; paged JSON items), parts ({literature_id, offset, limit}), corrections/draft-differences ({document_version_id, segment_id, max_bytes, continuation}), parsing-status ({literature_id, asset_id}), default ({literature_id, asset_id, asset_sha256}), resources ({document_version_id, limit, cursor}), resource ({document_version_id, resource_id}; returns MCP image content + ImageDescription, max_bytes/continuation not applicable), evidence ({evidence, max_bytes, continuation}), material ({literature_id, asset_id}). Bounded and read-only.",
    object({
      operation: {
        enum: [...DOCUMENT_INSPECT_OPERATIONS],
      },
      request: request,
    }),
  ),
];
export const EXTRACTION_MAINTENANCE_TOOLS: readonly Tool[] = [
  tool(
    "create_extraction",
    "Create a delivery operation from a previously prepared caller spec and fixed manifest. Does not perform automatic extraction.",
    object({ request: request }),
    "write",
  ),
  tool(
    "submit_extraction",
    "Validate and deliver caller-produced evidence-linked candidates. request follows ExtractionSubmission; retain idempotency keys on retry.",
    object({ request: request }),
    "write",
  ),
  tool(
    "close_extraction",
    "Explicitly close a delivery operation.",
    object({ operation_id: text }),
    "again",
  ),
  tool(
    "cancel_extraction",
    "Explicitly cancel a delivery operation without reverting accepted facts.",
    object({ operation_id: text }),
    "destroy",
  ),
  tool(
    "retain_extraction",
    "Validate the complete external candidate through extraction delivery, then explicitly retain its content and evidence beyond receipt expiry.",
    object({ request: request }),
    "write",
  ),
  tool(
    "cleanup_extractions",
    "Explicitly clean expired extraction handoff data using the extraction owner's retention rules.",
    object({ limit: { type: "integer", minimum: 1, maximum: 1000 } }),
    "destroy",
  ),
  tool(
    "form_drafts",
    "Freeze and start a durable draft backfill task from existing raw parses. selector is the same query/literatures scope as PDF acquisition (for query selectors, omitting collection_scope targets collected papers only; pass collection_scope:'all' to add the pool; receipt echoes collection_scope); include_older_method defaults false. Does not parse, archive, call models or use network. Returns a saved job with goal draft and scope; jobs gives its progress and can cancel it. Committed drafts survive cancellation.",
    object(
      {
        selector: request,
        include_older_method: { type: "boolean" },
        idempotency_key: text,
      },
      ["selector", "idempotency_key"],
    ),
    "write",
  ),
];
