import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type {
  Application,
  QueryApplication,
} from "../../bootstrap/application.js";
import { DocumentReadError } from "../../document/read.js";
import {
  executeMaintenance,
  type MaintenanceOperation,
} from "../../entry/maintenance-operations.js";
import {
  executeQuery,
  operationRecord,
  ProductOperationError,
  type QueryOperation,
} from "../../entry/query-operations.js";
import { formatMcpImageResult, isMcpImageMimeType } from "../image-content.js";
import {
  failureOf,
  InvalidArguments,
  result,
  schemaFields,
  WrongTool,
} from "./failure.js";
import {
  DOCUMENT_INSPECT_OPERATIONS,
  DOCUMENT_READ_OPERATIONS,
  EXTRACTION_MAINTENANCE_TOOLS,
  EXTRACTION_QUERY_TOOLS,
} from "./tools.js";

const PAYLOAD_MAX_BYTES = 1024 * 1024 + 4096;
const READS: Readonly<Record<string, QueryOperation>> = {
  prepare_extraction: "extraction-prepare",
  read_extraction: "extraction-operation-read",
  read_extraction_receipt: "extraction-receipt",
  form_drafts_preview: "form-drafts-preview",
};
const WRITES: Readonly<Record<string, MaintenanceOperation>> = {
  create_extraction: "extraction-operation",
  submit_extraction: "extraction-submit",
  close_extraction: "extraction-close",
  cancel_extraction: "extraction-cancel",
  cleanup_extractions: "extraction-cleanup",
  form_drafts: "form-drafts",
};
/** These hold their request in `request`; the others are it themselves. */
const requestOf = (args: Record<string, unknown>) =>
  Object.hasOwn(args, "request") ? args.request : args;
const holds = (operations: readonly string[], operation: unknown) =>
  operations.includes(String(operation));

/** One image of a parsed document, as image content. */
async function resource(
  q: QueryApplication,
  request: unknown,
  signal: AbortSignal,
): Promise<CallToolResult> {
  if (q.readiness.status !== "ready" || !q.documentRead)
    throw new ProductOperationError("query-unavailable");
  const { document_version_id, resource_id } = operationRecord(
      request,
      ["document_version_id", "resource_id"],
      ["max_bytes", "continuation"],
    ),
    loaded = await q.documentRead.withResourceBytes(
      { document_version_id, resource_id },
      async (document, found, chunks) => {
        const parts: Buffer[] = [];
        for await (const chunk of chunks) parts.push(Buffer.from(chunk));
        return { document, found, bytes: Buffer.concat(parts) };
      },
      signal,
    ),
    { artifact } = loaded.found;
  if (!isMcpImageMimeType(artifact.media_type))
    throw new DocumentReadError("document-unsupported");
  try {
    return await formatMcpImageResult({
      bytes: loaded.bytes,
      mimeType: artifact.media_type,
      page: null,
      source: {
        kind: "document-resource",
        document_version_id: loaded.document.document_version_id,
        resource_id: loaded.found.resource_id,
        resource_sha256: artifact.sha256,
      },
    });
  } catch (error) {
    throw new DocumentReadError("document-integrity", { cause: error });
  }
}

/** The tools for delivering extracted candidates, for one connection. */
export function extractionTools(
  reading: () => Promise<QueryApplication>,
  application: () => Promise<Application>,
  maintenance: boolean,
) {
  const tools = [
      ...EXTRACTION_QUERY_TOOLS,
      ...(maintenance ? EXTRACTION_MAINTENANCE_TOOLS : []),
    ],
    ajv = new Ajv2020({ strict: false, allErrors: true }),
    checks = new Map(
      tools.map(({ name, inputSchema }) => [
        name,
        // Its contract checks the request, and says more exactly what is wrong.
        name === "document_read" ? undefined : ajv.compile(inputSchema),
      ]),
    );
  const checked = (name: string, args: Record<string, unknown>) => {
    const check = checks.get(name);
    if (check && !check(args))
      throw new InvalidArguments(schemaFields(check.errors));
  };
  const read = async (
    name: "document_read" | "document_inspect",
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const { operation, request } = args;
    const inspects = name === "document_inspect",
      [own, other, others] = inspects
        ? ([
            DOCUMENT_INSPECT_OPERATIONS,
            DOCUMENT_READ_OPERATIONS,
            "document_read",
          ] as const)
        : ([
            DOCUMENT_READ_OPERATIONS,
            DOCUMENT_INSPECT_OPERATIONS,
            "document_inspect",
          ] as const);
    if (holds(other, operation))
      throw new WrongTool(
        `Operation '${String(operation)}' belongs to ${others}; call ${others} instead of ${name}.`,
      );
    if (!holds(own, operation))
      throw new InvalidArguments([
        { path: "operation", reason: `expected one of: ${own.join(", ")}` },
      ]);
    checked(name, args);
    if (operation === "resource")
      return resource(await reading(), request, signal);
    const layers =
      operation === "layers" &&
      (request as { part?: unknown } | null | undefined)?.part === "overview";
    return result(
      await executeQuery(
        await reading(),
        (operation === "reference-texts"
          ? "document-reference-texts-page"
          : `document-${String(operation)}`) as QueryOperation,
        layers ? { detail: "brief", ...(request as object) } : request,
        signal,
      ),
    );
  };
  return {
    tools,
    has: (name: string) => checks.has(name),
    async call(
      name: string,
      args: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<CallToolResult> {
      try {
        const bytes = Buffer.byteLength(JSON.stringify(args));
        if (bytes > PAYLOAD_MAX_BYTES)
          throw new InvalidArguments([
            {
              path: "$",
              reason: `payload exceeds size limit (${bytes} bytes > ${PAYLOAD_MAX_BYTES} bytes); split large inputs across calls`,
            },
          ]);
        if (name === "document_read" || name === "document_inspect")
          return await read(name, args, signal);
        checked(name, args);
        if (name === "retain_extraction") {
          const { processorRetention } = await application();
          if (!processorRetention)
            throw new ProductOperationError("operation-unavailable");
          return result(await processorRetention.retain(args.request, signal));
        }
        return result(
          Object.hasOwn(WRITES, name)
            ? await executeMaintenance(
                await application(),
                WRITES[name]!,
                requestOf(args),
                signal,
              )
            : await executeQuery(
                await reading(),
                READS[name]!,
                requestOf(args),
                signal,
              ),
        );
      } catch (error) {
        return failureOf(error);
      }
    },
  };
}
