import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  ContractValidationError,
  type ContractValidationField,
} from "@sciretriever/contracts";
import type { ErrorObject } from "ajv";
import { DocumentReadError } from "../../document/read.js";
import { catalogCorruption } from "../../storage/sqlite/errors.js";

const MAX_FIELDS = 20;
const RESULT_MAX_BYTES = 4 * 1024 * 1024;
interface Field {
  readonly path: string;
  readonly reason: string;
}
/** Arguments that do not fit the tool's schema. */
export class InvalidArguments extends Error {
  constructor(readonly fields: readonly Field[]) {
    super("invalid-request");
  }
}
/** Arguments that belong to another tool; its message says to which. */
export class WrongTool extends Error {}

export function result(value: unknown): CallToolResult {
  const structuredContent = { protocol_version: 1, result: value },
    text = JSON.stringify(structuredContent);
  if (Buffer.byteLength(text) > RESULT_MAX_BYTES)
    throw Object.assign(new Error("response too large"), {
      code: "response-budget",
    });
  return { content: [{ type: "text", text }], structuredContent };
}
const failed = (failure: Record<string, unknown>): CallToolResult => ({
  isError: true,
  ...result({ failure }),
});

function pathOf(instancePath: string, property?: string): string {
  const parts = instancePath
    .split("/")
    .slice(1)
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (property) parts.push(property);
  return (
    parts
      .map((part, index) =>
        /^\d+$/u.test(part) ? `[${part}]` : index === 0 ? part : `.${part}`,
      )
      .join("") || "$"
  );
}
export function schemaFields(
  errors: readonly ErrorObject[] | null | undefined,
): readonly Field[] {
  const fields = (errors ?? []).map(({ instancePath, keyword, ...error }) => {
    const params = error.params as Record<string, unknown>;
    return {
      path: pathOf(
        instancePath,
        (params.missingProperty ?? params.additionalProperty) as
          | string
          | undefined,
      ),
      reason:
        keyword === "required"
          ? "required"
          : keyword === "additionalProperties"
            ? "unknown field"
            : keyword === "enum"
              ? `expected one of: ${(params.allowedValues as unknown[]).join(", ")}`
              : (error.message ?? `violates ${keyword}`),
    };
  });
  return fields
    .filter(
      ({ path, reason }, i) =>
        fields.findIndex((f) => f.path === path && f.reason === reason) === i,
    )
    .slice(0, MAX_FIELDS);
}
/** Where a contract found fault; it sees `request` only. */
function contractFields(error: ContractValidationError): readonly Field[] {
  const at = (path: string) =>
    /^(?:\$|request)(?:\.|$)/u.test(path) ? path : `request.${path}`;
  return error.fields.length
    ? error.fields
        .slice(0, MAX_FIELDS)
        .map(({ path, reason }: ContractValidationField) => ({
          path: at(path),
          reason,
        }))
    : error.path.length
      ? [{ path: at(error.path.join(".")), reason: "invalid value" }]
      : [];
}

const MESSAGES: Readonly<Record<string, string>> = {
  "document-invalid":
    "The document cursor, range, or target identifier is invalid for this document version.",
  "document-missing":
    "The requested document version or source material was not found.",
  "material-missing":
    "The requested document version or source material was not found.",
  "document-v3-required":
    "This document version does not support the requested read operation.",
  "document-unsupported":
    "This document version does not support the requested read operation.",
  "translation-unavailable":
    "No matching stored translation is available for this document version and target language.",
  "layers-unavailable":
    "No reading layers are available for this document version.",
  "literature-not-found": "The requested literature was not found.",
  "image-too-large":
    "The requested image still exceeds 2 MiB even after resizing to max 2,000 px on the long edge.",
  "query-unavailable":
    "The requested operation is unavailable in this server mode or session state.",
  "operation-unavailable":
    "The requested operation is unavailable in this server mode or session state.",
};
function messageOf(code: string, fields: readonly Field[]): string {
  const where = fields.length
    ? ` (${fields
        .slice(0, 4)
        .map((f) => f.path)
        .join(", ")}${fields.length > 4 ? ", ..." : ""})`
    : "";
  if (code === "invalid-request")
    return `Invalid tool arguments${where}. Check the tool schema and retry.`;
  if (code === "invalid-contract")
    return `Request contract validation failed${where}. Check required fields and value types, then retry.`;
  return (
    MESSAGES[code] ??
    `Operation failed (${code}). Inspect the error code, fields, or task status before retrying.`
  );
}

/** A damaged catalog, told with what to do about it; nothing for other errors. */
export function damagedCatalog(error: unknown): CallToolResult | undefined {
  const corruption = catalogCorruption(error);
  if (!corruption) return undefined;
  const { code, maintenance_hint, sqlite_code } = corruption;
  return failed({
    ...{ code, maintenance_hint },
    technical_details: { sqlite_code },
  });
}
/** Stable codes and fields only: neither the request nor the raw exception. */
export function failureOf(error: unknown): CallToolResult {
  const damaged = damagedCatalog(error);
  if (damaged) return damaged;
  if (error instanceof WrongTool)
    return failed({
      code: "mcp-input-invalid",
      data: { hint: error.message },
      message: error.message,
    });
  const given = (error as { code?: unknown } | null | undefined)?.code,
    code =
      typeof given === "string" && /^[a-z][a-z0-9-]{1,95}$/u.test(given)
        ? given
        : error instanceof InvalidArguments ||
            error instanceof TypeError ||
            error instanceof ContractValidationError
          ? "invalid-request"
          : "operation-failed",
    fields =
      error instanceof InvalidArguments
        ? error.fields
        : error instanceof ContractValidationError
          ? contractFields(error)
          : [];
  return failed({
    code,
    ...(fields.length ? { fields } : {}),
    // A refused read may say why (layers-unavailable: state, reason).
    ...(error instanceof DocumentReadError ? error.details : {}),
    message: messageOf(code, fields),
  });
}
