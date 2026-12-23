import { createLibraryConfigurationOwner } from "../configuration/account-library.js";
import { DocumentReadError } from "../document/read.js";
import { DuplicateError } from "../literature/duplicates.js";
import { MarkError } from "../literature/marks.js";
import { NoteError } from "../literature/notes.js";
import { validationFailureMessage } from "./task-read-schema.js";
import { applyBrowseQueryArgs } from "../literature/query.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";
import { NetworkBudgetCoordinator } from "../network/budget.js";
import { withoutRestartAdmission } from "../application/restart-admission.js";
import { withActivity, machineActor } from "../logging/activity.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  agentKeyTierCovers,
  ContractValidationError,
  DOCUMENT_READ_TOOL_SCHEMA,
  parseLiteratureId,
  SEARCH_CONTEXT_TOOL_SCHEMA,
  type ContractValidationField,
} from "@sciretriever/contracts";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import {
  createApplication,
  createQueryApplication,
  type Application,
  type QueryApplication,
} from "../bootstrap/application.js";
import {
  fixedConfigurationHome,
  TypeScriptConfigurationOwner,
  type ConfigurationProbeSeams,
} from "../configuration/owner.js";
import {
  executeMaintenance,
  type MaintenanceOperation,
} from "../entry/maintenance-operations.js";
import { classifyMcpToolCall } from "./access-classification.js";
import { readMcpPublicConfigurationSnapshot } from "./public-configuration.js";
import {
  queryProcessors,
  submitProcessor,
} from "../entry/processor-operations.js";
import {
  executeQuery,
  operationRecord,
  ProductOperationError,
  type QueryOperation,
} from "../entry/query-operations.js";
import { ProofreadError } from "../proofread/service.js";
import { formatMcpImageResult, isMcpImageMimeType } from "./image-content.js";
import { ProcessorQueryError } from "../storage/processor-results.js";
import {
  MachineWorkbenchClient,
  workbenchOrigin,
  type WorkbenchOperation,
} from "../workbench/machine-client.js";
import { PdfUploads } from "./pdf-upload.js";
import {
  beyondKeyTier,
  LOCAL_KEY,
  type HeldKey,
  type keyOfRequest,
} from "./key-tier.js";
import { AGENT_TOOL_WORK } from "./agent-tools.js";
import { serverInfo } from "./server-info.js";
import { isWholeArgumentError, parseWholeArguments } from "./envelope-parse.js";
import { createIntakeWithdrawal } from "./intake-withdrawal.js";
import {
  citationDiscoveryInput,
  topicDiscoveryInput,
} from "./discovery-args.js";
import { submitMetadataTask } from "../entry/metadata-task.js";
import type { SharedViewService } from "../workbench/shared-view.js";
import {
  BROWSER_MAINTENANCE_TOOLS,
  BROWSER_QUERY_TOOLS,
  DOCUMENT_INSPECT_OPERATIONS,
  DOCUMENT_READ_OPERATIONS,
  HTTP_CORE_TOOL_NAMES,
  HTTP_CORE_TOOL_SET,
  HTTP_DISCOVERY_TOOLS,
  HTTP_DISCOVERY_TOOL_SET,
  HTTP_ON_DEMAND_TOPICS,
  HTTP_ON_DEMAND_TOPIC_MAP,
  HTTP_ON_DEMAND_TOOL_SET,
  MAINTENANCE_TOOLS,
  QUERY_TOOLS,
  SHARED_VIEW_TOOLS,
  TOOL_STRICT_SCHEMAS,
} from "./tools.js";

export interface McpOptions {
  /** Internal HTTP admission by key (fixed audit actor). */
  readonly httpAccess?: {
    readonly actor: string;
    /** The key one request came with; over stdio there is none, and no limit. */
    readonly key: typeof keyOfRequest;
  };
  /** Told to the client on connecting. */
  readonly instructions?: string;
  /** HTTP-only shared view coordinator owned by the Web workbench. */
  readonly sharedView?: SharedViewService;
  /** Borrowed Web owners are closed by Web, never by an MCP connection. */
  readonly sharedApplications?: boolean;
  /** Explicit local owner of live Browser sessions; no discovery through shared storage. */
  readonly workbenchUrl?: string;
  readonly maintenance?: boolean;
  readonly configurationOwner?: TypeScriptConfigurationOwner;
  readonly probeSeams?: ConfigurationProbeSeams;
  /** Internal isolation seam; the ordinary command always uses the configuration owner's fixed home. */
  readonly home?: string;
  /** System configuration home when operating on a member/secondary account library (`--account`). */
  readonly systemHome?: string;
  readonly applicationFactory?: () => Promise<Application>;
  readonly queryFactory?: () => Promise<QueryApplication>;
  readonly now?: () => number;
  /** How long `add` waits; tests give less. */
  readonly patience?: number;
}
function unavailable(): never {
  throw Object.assign(new Error("capability unavailable"), {
    code: "capability-unavailable",
  });
}
interface McpValidationField {
  readonly path: string;
  readonly reason: string;
}

class McpValidationError extends Error {
  constructor(
    readonly code: "invalid-request" | "unknown-tool",
    readonly fields: readonly McpValidationField[] = [],
  ) {
    super(code);
    this.name = "McpValidationError";
  }
}

class McpInputInvalidError extends Error {
  readonly code = "mcp-input-invalid" as const;
  constructor(readonly hint: string) {
    super(hint);
    this.name = "McpInputInvalidError";
  }
}

const DOCUMENT_READ_OP_SET: ReadonlySet<string> = new Set(
  DOCUMENT_READ_OPERATIONS,
);
const DOCUMENT_INSPECT_OP_SET: ReadonlySet<string> = new Set(
  DOCUMENT_INSPECT_OPERATIONS,
);
const ALL_TOPIC_LIST = HTTP_ON_DEMAND_TOPICS.map((t) => t.topic).join(", ");

const MAX_VALIDATION_FIELDS = 20;

/** Reads whose arguments are, as they stand, the request of one query. */
const WHOLE_ARGUMENT_QUERIES: Readonly<Record<string, QueryOperation>> = {
  reading_status: "reading-status",
  filters_query: "filters",
  folders_query: "folders",
  library_trash_query: "library-trash",
  duplicates_query: "duplicates",
  marks_query: "marks",
  attachments_query: "attachments",
  notes_query: "notes",
};
const REQUEST_WRAPPED_TOOLS = new Set([
  "document_read",
  "document_inspect",
  "search_context",
  "search_unified",
  "read_references",
  "intake_batches",
  "prepare_extraction",
  "processor_query",
  "submit_processor",
  "retain_extraction",
  "create_task",
  "create_extraction",
  "submit_extraction",
  "runtime_create_task",
]);

function pointerToPath(instancePath: string, property?: string): string {
  const parts = instancePath
    .split("/")
    .slice(1)
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (property) parts.push(property);
  if (parts.length === 0) return "$";
  return parts
    .map((part, index) =>
      /^\d+$/u.test(part) ? `[${part}]` : index === 0 ? part : `.${part}`,
    )
    .join("");
}

function formatAjvErrors(
  errors: readonly ErrorObject[] | null | undefined,
): readonly McpValidationField[] {
  if (!errors || errors.length === 0) return [];
  const specific = errors.filter(
    (err) => err.keyword !== "oneOf" && err.keyword !== "anyOf",
  );
  const source = specific.length > 0 ? specific : errors;
  const seen = new Set<string>();
  const fields: McpValidationField[] = [];
  for (const err of source) {
    if (fields.length >= MAX_VALIDATION_FIELDS) break;
    const params = err.params as Record<string, unknown>;
    let path = pointerToPath(err.instancePath);
    let reason = "invalid value";
    switch (err.keyword) {
      case "required": {
        const missing =
          typeof params.missingProperty === "string"
            ? params.missingProperty
            : undefined;
        path = pointerToPath(err.instancePath, missing);
        reason = "required";
        break;
      }
      case "additionalProperties": {
        const extra =
          typeof params.additionalProperty === "string"
            ? params.additionalProperty
            : undefined;
        path = pointerToPath(err.instancePath, extra);
        reason = "unknown field";
        break;
      }
      case "type":
        reason = `expected ${Array.isArray(params.type) ? params.type.join(" | ") : String(params.type ?? "valid type")}`;
        break;
      case "enum": {
        const allowed = Array.isArray(params.allowedValues)
          ? params.allowedValues.slice(0, 12).map((v) => String(v))
          : [];
        reason =
          allowed.length > 0
            ? `expected one of: ${allowed.join(", ")}${Array.isArray(params.allowedValues) && params.allowedValues.length > 12 ? ", ..." : ""}`
            : "value not in allowed enum";
        break;
      }
      case "const":
        reason = `expected ${JSON.stringify(params.allowedValue)}`;
        break;
      case "pattern":
        reason = "invalid format";
        break;
      case "minimum":
      case "maximum":
      case "exclusiveMinimum":
      case "exclusiveMaximum":
      case "minLength":
      case "maxLength":
      case "minItems":
      case "maxItems":
      case "uniqueItems":
        reason = err.message ?? `violates ${err.keyword}`;
        break;
      case "oneOf":
      case "anyOf":
        reason = "does not match any allowed input shape";
        break;
      default:
        reason = err.message ?? `violates ${err.keyword}`;
        break;
    }
    const key = `${path}\u0000${reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fields.push({ path, reason });
  }
  return fields;
}

function formatContractFields(
  error: ContractValidationError,
  toolName: string,
): readonly McpValidationField[] {
  const wrap =
    REQUEST_WRAPPED_TOOLS.has(toolName) && !isWholeArgumentError(error);
  const qualify = (fieldPath: string): string => {
    if (
      !wrap ||
      fieldPath === "$" ||
      fieldPath === "request" ||
      fieldPath.startsWith("request.")
    )
      return fieldPath;
    return `request.${fieldPath}`;
  };
  if (error.fields.length > 0)
    return error.fields
      .slice(0, MAX_VALIDATION_FIELDS)
      .map((field: ContractValidationField) => ({
        path: qualify(field.path),
        reason: field.reason,
      }));
  if (error.path.length > 0)
    return [
      {
        path: qualify(error.path.join(".")),
        reason: "invalid value",
      },
    ];
  return [];
}

function formatFailureMessage(
  code: string,
  fields?: readonly McpValidationField[],
): string {
  const fieldSummary =
    fields && fields.length > 0
      ? ` (${fields
          .slice(0, 4)
          .map((f) => f.path)
          .join(", ")}${fields.length > 4 ? ", ..." : ""})`
      : "";
  switch (code) {
    case "invalid-request":
      return validationFailureMessage(true, fieldSummary);
    case "invalid-contract":
      return validationFailureMessage(false, fieldSummary);
    case "unknown-tool":
      return "Unknown or unavailable tool in this MCP session. Call tools/list to inspect available tools.";
    case "archive-contract-obsolete":
      return "Obsolete archive contract. Supply schema_version 2 and use current v2 tools.";
    case "document-invalid":
      return "The document cursor, range, or target identifier is invalid for this document version.";
    case "document-missing":
    case "material-missing":
      return "The requested document version or source material was not found.";
    case "document-v3-required":
    case "document-unsupported":
      return "This document version does not support the requested read operation.";
    case "translation-unavailable":
      return "No matching stored translation is available for this document version and target language.";
    case "layers-unavailable":
      return "No reading layers are available for this document version.";
    case "literature-not-found":
      return "The requested literature was not found.";
    case "reference-not-found":
      return "The requested literature or parsed reference entry was not found.";
    case "reference-without-doi":
      return "The parsed reference has no DOI and no fallback doi was supplied.";
    case "intake-lookup-too-many":
      return "Too many input lines. Submit at most 200 non-empty lines per call.";
    case "duplicate-pair-missing":
      return "The requested duplicate pair_id was not found in the latest completed duplicate-scan result.";
    case "duplicate-pair-stale":
      return "One or both papers in this duplicate pair have been deleted, withdrawn, or merged since the scan; run duplicates_scan again.";
    case "duplicate-pair-busy":
      return "One of the papers in this duplicate pair has an active queued or running task; wait for it to finish before merging.";
    case "image-too-large":
      return "The requested image still exceeds 2 MiB even after resizing to max 2,000 px on the long edge.";
    case "admin-only":
      return "Administrator role required for this configuration operation.";
    case "query-unavailable":
    case "operation-unavailable":
      return "The requested operation is unavailable in this server mode or session state.";
    default:
      return `Operation failed (${code}). Inspect the error code, fields, or task status before retrying.`;
  }
}

export const MCP_TOOL_PAYLOAD_MAX_BYTES = 1024 * 1024 + 4096;
export const MCP_PROOFREAD_SAVE_MAX_BYTES = 9 * 1024 * 1024;
export const MCP_BIBLIOGRAPHY_CONTENT_MAX_BYTES = 768 * 1024;

function resolveMoreTools(
  args: Record<string, unknown>,
  toolsByName: ReadonlyMap<string, Tool>,
): CallToolResult {
  const topic = args.topic;
  const toolName = args.tool;
  if (topic !== undefined && toolName !== undefined)
    throw new McpInputInvalidError(
      "Pass either 'topic' or 'tool' to more_tools, not both.",
    );
  const toDef = (def: Tool, inputSchema = def.inputSchema) => ({
    name: def.name,
    description: def.description,
    inputSchema,
    annotations: def.annotations,
  });
  if (toolName !== undefined) {
    const def = toolsByName.get(String(toolName));
    if (!def)
      throw new McpInputInvalidError(
        `Unknown tool '${String(toolName)}'. Call more_tools({}) to list available topics and tool names.`,
      );
    return result(
      toDef(def, TOOL_STRICT_SCHEMAS.get(def.name) ?? def.inputSchema),
    );
  }
  if (topic === undefined)
    return result({
      topics: HTTP_ON_DEMAND_TOPICS.map((entry) => ({
        topic: entry.topic,
        title: entry.title,
        summary: entry.summary,
        tools: entry.tools.filter((name) => toolsByName.has(name)),
      })),
    });
  const entry = HTTP_ON_DEMAND_TOPIC_MAP.get(String(topic));
  if (!entry)
    throw new McpInputInvalidError(
      `Unknown topic '${String(topic)}'. Available topics: ${ALL_TOPIC_LIST}.`,
    );
  return result({
    topic: entry.topic,
    tools: entry.tools.flatMap((name) => {
      const def = toolsByName.get(name);
      return def ? [toDef(def)] : [];
    }),
  });
}

function result(value: unknown): CallToolResult {
  const structuredContent = { protocol_version: 1, result: value };
  const text = JSON.stringify(structuredContent);
  if (Buffer.byteLength(text) > 4 * 1024 * 1024)
    throw Object.assign(new Error("response too large"), {
      code: "response-budget",
    });
  return { content: [{ type: "text", text }], structuredContent };
}
const hinted = (hint: string): CallToolResult => ({
  isError: true,
  ...result({
    failure: { code: "mcp-input-invalid", data: { hint }, message: hint },
  }),
});
/** Only protocol adaptation lives here. All operations go through the production Application. */
export function createMcpServer(options: McpOptions = {}) {
  const browserOrigin = options.workbenchUrl
    ? workbenchOrigin(options.workbenchUrl)
    : null;
  let browser: MachineWorkbenchClient | undefined;
  const server = new Server(serverInfo, {
    capabilities: { tools: {} },
    ...(options.instructions ? { instructions: options.instructions } : {}),
  });
  const tools = [
    ...QUERY_TOOLS,
    ...(options.maintenance ? MAINTENANCE_TOOLS : []),
    ...(options.httpAccess && options.sharedView ? SHARED_VIEW_TOOLS : []),
    ...(browserOrigin
      ? [
          ...BROWSER_QUERY_TOOLS,
          ...(options.maintenance ? BROWSER_MAINTENANCE_TOOLS : []),
        ]
      : []),
  ];
  const toolsByName = new Map(tools.map((item) => [item.name, item]));
  const listedTools = options.httpAccess
    ? [
        ...HTTP_CORE_TOOL_NAMES.flatMap((toolName) => {
          const entry = toolsByName.get(toolName);
          return entry ? [entry] : [];
        }),
        ...HTTP_DISCOVERY_TOOLS,
      ]
    : tools.map((entry) =>
        TOOL_STRICT_SCHEMAS.has(entry.name)
          ? { ...entry, inputSchema: TOOL_STRICT_SCHEMAS.get(entry.name)! }
          : entry,
      );
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validators = new Map<string, ReturnType<typeof ajv.compile> | null>(
    tools.map((item) => [
      item.name,
      // DSL-backed tools validate directly in their contract parsers (single source, no noisy multi-branch Ajv errors).
      TOOL_STRICT_SCHEMAS.has(item.name) ? null : ajv.compile(item.inputSchema),
    ]),
  );
  const discoveryValidators = options.httpAccess
    ? new Map(
        HTTP_DISCOVERY_TOOLS.map((item) => [
          item.name,
          ajv.compile(item.inputSchema),
        ]),
      )
    : undefined;
  const libraryHome = options.home ?? fixedConfigurationHome();
  const systemHome = options.systemHome ?? libraryHome;
  const configurationOwner =
    options.configurationOwner ??
    createLibraryConfigurationOwner(systemHome, libraryHome);
  const configurationNetwork =
    options.probeSeams?.network ?? new NetworkBudgetCoordinator();
  let app: Promise<Application> | undefined,
    query: Promise<QueryApplication> | undefined,
    closing: Promise<void> | undefined;
  const active = new Set<Promise<unknown>>();
  const stop = new AbortController();
  const uploads = new PdfUploads();
  const application = () => {
    if (!options.maintenance || stop.signal.aborted) unavailable();
    app ??= (
      options.applicationFactory ??
      (async () => {
        if (options.systemHome) {
          const { loadAccountLibraryContext } = await import(
            "../configuration/account-library.js"
          );
          const ctx = await loadAccountLibraryContext(systemHome, libraryHome);
          return createApplication(libraryHome, {
            systemHome: ctx.systemHome,
            configurationOwner: ctx.owner,
            configurationSnapshot: ctx.snapshot,
            startupCredentials: ctx.credentials,
            networkBudget: configurationNetwork,
          });
        }
        return createApplication(configurationOwner.home, {
          configurationOwner,
          networkBudget: configurationNetwork,
        });
      })
    )();
    return app;
  };
  const reading = () => {
    if (stop.signal.aborted) unavailable();
    query ??= (
      options.queryFactory ??
      (async () => {
        if (options.systemHome) {
          const { loadAccountLibraryContext } = await import(
            "../configuration/account-library.js"
          );
          const ctx = await loadAccountLibraryContext(systemHome, libraryHome);
          return createQueryApplication(libraryHome, {
            configuration: ctx.snapshot.configuration,
            ...(ctx.snapshot.configuration.paths.catalog_path
              ? { catalog_path: ctx.snapshot.configuration.paths.catalog_path }
              : {}),
            ...(ctx.snapshot.configuration.paths.artifact_root
              ? {
                  artifact_root: ctx.snapshot.configuration.paths.artifact_root,
                }
              : {}),
          });
        }
        return createQueryApplication(libraryHome);
      })
    )();
    return query;
  };
  const intakeWithdrawal = createIntakeWithdrawal(
    reading,
    application,
    options.now,
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (stop.signal.aborted) unavailable();
    return { tools: listedTools };
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> => {
    if (name === "shared_view_query" || name === "shared_view_show") {
      if (!options.httpAccess || !options.sharedView) unavailable();
      if (name === "shared_view_query")
        return options.sharedView.queryViews(args, options.httpAccess.actor);
      return options.sharedView.createShow(
        args,
        options.httpAccess.actor,
        signal,
      );
    }
    if (name.startsWith("browser_") || name.startsWith("runtime_")) {
      if (!browserOrigin) unavailable();
      if (name === "browser_disconnect") {
        await browser?.close();
        browser = undefined;
        return { disconnected: true };
      }
      browser ??= new MachineWorkbenchClient(
        browserOrigin,
        options.maintenance,
      );
      const routes: Record<string, WorkbenchOperation> = {
        runtime_list_tasks: "task-list",
        runtime_read_task: "task-read",
        runtime_create_task: "task-create",
        runtime_control_task: "task-control",
      };
      const operation = Object.hasOwn(routes, name)
        ? routes[name]!
        : (name
            .slice("browser_".length)
            .replaceAll("_", "-") as WorkbenchOperation);
      return browser.execute(
        operation,
        name === "runtime_create_task" ? args.request : args,
        signal,
      );
    }
    if (
      [
        "begin_pdf_upload",
        "append_pdf_upload",
        "commit_pdf_upload",
        "supplement_pdf_upload",
        "discard_pdf_upload",
      ].includes(name)
    ) {
      if (!options.maintenance) unavailable();
      switch (name) {
        case "begin_pdf_upload":
          return uploads.begin(args);
        case "append_pdf_upload":
          return uploads.append(args);
        case "commit_pdf_upload":
          return uploads.commit(args, application, signal);
        case "supplement_pdf_upload":
          return uploads.supplement(
            args,
            application,
            options.httpAccess
              ? { kind: "web-key" }
              : { kind: "local", origin: "mcp" },
            signal,
          );
        case "discard_pdf_upload":
          return uploads.discard(args);
      }
    }
    if (name === "configuration_read") {
      operationRecord(args, []);
      return readMcpPublicConfigurationSnapshot(configurationOwner, signal);
    }
    if (name === "configuration_status") {
      operationRecord(args, []);
      if (app) return (await app).configurationStatus(signal);
      return configurationOwner.status(signal);
    }
    const maintenanceRoutes: Readonly<Record<string, MaintenanceOperation>> = {
      form_drafts: "form-drafts",
      snapshot_create: "snapshots",
      snapshot_rename: "snapshot-rename",
      folders_manage: "folders",
      filters_manage: "filters",
      marks_manage: "marks",
      attachments_manage: "attachments",
      notes_manage: "notes",
      reading_open: "reading-open",
      collect_literatures: "library-collect",
      uncollect_literatures: "library-uncollect",
      recognize_literatures: "literature-recognize",
      library_trash_manage: "library-trash",
      duplicates_scan: "duplicates-scan",
      duplicates_merge: "duplicates-merge",
      archive_manage: "archive",
      translate_document: "document-translate",
      archive_arrangement_edit: "archive-arrangement-edit",
      tags_manage: "tags",
      archive_references: "archive-references",
      metadata_edit: "metadata-edit",
      document_annotate: "document-annotate",
      document_publish_proofread: "document-publish-proofread",
      proofread_save: "proofread-save",
      proofread_build: "proofread-build",
      import_bibliography: "import-bibliography",
      add_literatures: "import-lookup",
      intake_batch_rename: "intake-batch-rename",
      discover_citations: "discover",
      create_task: "task-create",
      rebuild_index: "rebuild-index",
      refresh_index: "index-refresh",
      verify_index: "verify-index",
      verify_catalog: "verify-catalog",
      verify_projections: "verify-projections",
      rebuild_library_search: "rebuild-library-search",
      create_extraction: "extraction-operation",
      submit_extraction: "extraction-submit",
      close_extraction: "extraction-close",
      cancel_extraction: "extraction-cancel",
      cleanup_extractions: "extraction-cleanup",
    };
    if (Object.hasOwn(maintenanceRoutes, name)) {
      const a = await application();
      const input =
        name === "discover_citations"
          ? citationDiscoveryInput(args)
          : [
                "folders_manage",
                "filters_manage",
                "marks_manage",
                "attachments_manage",
                "notes_manage",
                "tags_manage",
                "archive_manage",
              ].includes(name)
            ? args
            : Object.hasOwn(args, "request")
              ? args.request
              : args;
      return executeMaintenance(a, maintenanceRoutes[name]!, input, signal);
    }
    if (name === "processor_query")
      return queryProcessors(
        await reading(),
        String(args.action),
        args.request,
        signal,
      );
    if (name === "retain_extraction") {
      const a = await application();
      if (!a.processorRetention) unavailable();
      return a.processorRetention.retain(args.request, signal);
    }
    if (name === "submit_processor")
      return submitProcessor(await application(), args.request, true, signal);
    if (name === "rebuild_processor_index") {
      const a = await application();
      if (!a.processors) unavailable();
      return a.processors.rebuild(
        args.result_ids === null ? undefined : (args.result_ids as string[]),
      );
    }
    if (name === "submit_processing") {
      const a = await application();
      if (!a.processingTasks) unavailable();
      const job = await a.processingTasks.submit(args);
      await a.processingTasks.start(job.job_id);
      return { job_id: job.job_id, status: job.status };
    }
    if (name === "acquire_pdf") {
      const a = await application();
      if (!a.jobService || !a.processingTasks) unavailable();
      const job = await a.jobService.create({
        target_kind: "selector",
        selector: {
          kind: "literatures",
          literature_ids: (args.literature_ids as string[]).map(
            parseLiteratureId,
          ),
        },
        goal: "pdf",
        policy_version: "mcp-pdf-v2",
        policy: { max_retries: 0 },
        idempotency_key: args.idempotency_key as string,
      });
      await a.processingTasks.start(job.job_id);
      return { job_id: job.job_id, status: job.status };
    }
    if (name === "lookup_metadata") {
      if (signal.aborted)
        throw new ProductOperationError("operation-cancelled");
      return submitMetadataTask(
        await application(),
        {
          kind: "lookup",
          literature_ids: args.literature_ids,
          ...(args.scan_limit === undefined
            ? {}
            : { scan_limit: args.scan_limit }),
        },
        { start: true },
      );
    }
    if (name === "discover_metadata") {
      if (signal.aborted)
        throw new ProductOperationError("operation-cancelled");
      return submitMetadataTask(
        await application(),
        topicDiscoveryInput(args),
        { start: true },
      );
    }
    if (name === "control_task") {
      const a = await application();
      if (!a.processingTasks) unavailable();
      const id = args.job_id as string;
      if (args.action !== "run")
        await a.processingTasks.control(
          id,
          args.action as "pause" | "cancel" | "resume" | "retry",
        );
      if (["run", "resume", "retry"].includes(String(args.action)))
        await a.processingTasks.start(
          id,
          args.action === "run" ? "start" : (args.action as "resume" | "retry"),
        );
      return a.processingTasks.read(id);
    }
    const q = await reading();
    if (Object.hasOwn(WHOLE_ARGUMENT_QUERIES, name))
      return executeQuery(q, WHOLE_ARGUMENT_QUERIES[name]!, args, signal);
    if (name === "search_library") {
      if (Object.hasOwn(args, "query")) {
        const queryObj =
          args.query &&
          typeof args.query === "object" &&
          !Array.isArray(args.query)
            ? (args.query as Record<string, unknown>)
            : null;
        const hasText =
          typeof queryObj?.text === "string" && queryObj.text.trim().length > 0;
        return executeQuery(
          q,
          "library-search",
          hasText && args.sort === undefined
            ? { ...args, sort: "relevance" }
            : args,
          signal,
        );
      }
      return executeQuery(
        q,
        "library-search",
        {
          query: { text: args.text },
          ...(args.limit === undefined ? {} : { limit: args.limit }),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          ...(args.window_cursor === undefined
            ? {}
            : { window_cursor: args.window_cursor }),
          ...(typeof args.text === "string" && args.text.trim()
            ? { sort: "relevance" }
            : {}),
        },
        signal,
      );
    }
    if (name === "snapshots_query")
      return executeQuery(q, "snapshots", args, signal);
    if (name === "archive_arrangement")
      return executeQuery(q, "archive-arrangement", args, signal);
    if (name === "archive_query")
      return executeQuery(q, "archive", args, signal);
    if (name === "tags_query") return executeQuery(q, "tags", args, signal);
    if (name === "usage_estimate")
      return executeQuery(q, "usage-estimate", args, signal);
    if (
      name === "intake_batch_withdrawal_preview" ||
      name === "intake_batch_withdraw" ||
      name === "intake_batch_restore"
    )
      return intakeWithdrawal(name, args);
    if (name === "agent_sessions")
      return executeQuery(q, "agent-sessions", args, signal);
    if (name === "proofread_page")
      return executeQuery(q, "proofread-page", args, signal);
    if (name === "document_read" || name === "document_inspect") {
      const op = String(args.operation);
      if (name === "document_read" && !DOCUMENT_READ_OP_SET.has(op))
        parseWholeArguments(DOCUMENT_READ_TOOL_SCHEMA, args);
      const raw = args.request as Record<string, unknown> | null;
      const req =
        name === "document_read" &&
        op === "layers" &&
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        raw.part === "overview" &&
        !Object.hasOwn(raw, "detail")
          ? { ...raw, detail: "brief" }
          : args.request;
      return executeQuery(
        q,
        (name === "document_inspect" && op === "reference-texts"
          ? "document-reference-texts-page"
          : `document-${op}`) as QueryOperation,
        req,
        signal,
      );
    }
    if (name === "search_context") {
      if (args.kind !== "material" && args.kind !== "knowledge")
        parseWholeArguments(SEARCH_CONTEXT_TOOL_SCHEMA, args);
      return executeQuery(
        q,
        args.kind === "knowledge" ? "knowledge-context" : "context",
        args.request,
        signal,
      );
    }
    if (name === "search_unified")
      return executeQuery(q, "unified-search", args.request, signal);
    const routes: Readonly<Record<string, QueryOperation>> = {
      list_tasks: "task-list",
      read_artifact_chunk: "artifact-chunk",
      export_bibliography: "bibliography-export",
      inspect_task: "task-detail",
      status: "status",
      intake_batch_status: "intake-batch-status",
      intake_batch_report: "intake-batch-report",
      intake_batches: "intake-batches",
      task_run: "task-run",
      source_statistics: "source-statistics",
      operation_history: "operation-history",
      processor_runs: "processor-runs",
      literature_results: "literature-results",
      metadata_fields: "metadata-fields",
      document_annotation: "document-annotation",
      proofread_text: "proofread-text",
      proofread_inspect: "proofread-inspect",
      library_counts: "library-counts",
      library_facets: "library-facets",
      library_exact_count: "library-exact-count",
      acquire_pdf_preview: "acquire-pdf-preview",
      form_drafts_preview: "form-drafts-preview",
      index_status: "index-status",
      read_literature: "literature-read-mcp",
      read_task: "task-detail",
      read_article_identity: "article-identity",
      prepare_analysis_inputs: "analysis-inputs",
      read_references: "references",
      read_reference: "reference-read",
      prepare_extraction: "extraction-prepare",
      read_extraction: "extraction-operation-read",
      read_extraction_receipt: "extraction-receipt",
    };
    if (!Object.hasOwn(routes, name)) unavailable();
    // A host sharing its running Application (HTTP MCP) answers with the
    // registry actually in use; otherwise the query side reads configuration.
    if (name === "status" && (app || options.applicationFactory)) {
      const running = (await application()).metadata;
      return {
        ...((await executeQuery(q, "status", args, signal)) as object),
        metadata_sources: {
          topic_search: [...running.topic_selection],
          lookup: [...running.lookup_selection],
        },
      };
    }
    return executeQuery(
      q,
      routes[name]!,
      applyBrowseQueryArgs(args, name),
      signal,
    );
  };
  const callImageTool = async (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CallToolResult> => {
    const q = await reading();
    if (q.readiness.status !== "ready")
      throw new ProductOperationError("query-unavailable");
    if (name === "proofread_page") {
      if (!q.proofreadRead)
        throw new ProductOperationError("query-unavailable");
      const rendered = await q.proofreadRead.pageBytes(args, signal);
      if (!isMcpImageMimeType(rendered.media_type))
        throw new ProofreadError("proofread-invalid");
      try {
        return await formatMcpImageResult({
          bytes: rendered.data,
          mimeType: rendered.media_type,
          width: rendered.width,
          height: rendered.height,
          page: rendered.page,
          source: {
            kind: "pdf-page",
            asset_id: rendered.asset_id,
            asset_sha256: rendered.asset_sha256,
            page: rendered.page,
            region: rendered.region,
          },
        });
      } catch (error) {
        throw new ProofreadError("proofread-invalid", { cause: error });
      }
    }
    if (!q.documentRead) throw new ProductOperationError("query-unavailable");
    const req = operationRecord(
      args.request,
      ["document_version_id", "resource_id"],
      ["max_bytes", "continuation"],
    );
    const loaded = await q.documentRead.withResourceBytes(
      {
        document_version_id: req.document_version_id,
        resource_id: req.resource_id,
      },
      async (document, resource, chunks) => {
        const parts: Buffer[] = [];
        for await (const chunk of chunks) parts.push(Buffer.from(chunk));
        return {
          document,
          resource,
          bytes: Buffer.concat(parts),
        };
      },
      signal,
    );
    if (!isMcpImageMimeType(loaded.resource.artifact.media_type))
      throw new DocumentReadError("document-unsupported");
    try {
      return await formatMcpImageResult({
        bytes: loaded.bytes,
        mimeType: loaded.resource.artifact.media_type,
        page: null,
        source: {
          kind: "document-resource",
          document_version_id: loaded.document.document_version_id,
          resource_id: loaded.resource.resource_id,
          resource_sha256: loaded.resource.artifact.sha256,
        },
      });
    } catch (error) {
      throw new DocumentReadError("document-integrity", { cause: error });
    }
  };
  /** Every call of a tool ends here, whatever it came through. */
  const invokeTool = async (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    key: HeldKey,
  ): Promise<CallToolResult> => {
    try {
      if (stop.signal.aborted) unavailable();
      const needs = classifyMcpToolCall(name, args);
      if (!needs) throw new McpValidationError("unknown-tool");
      if (!agentKeyTierCovers(key.tier, needs))
        return beyondKeyTier(name, key, needs);
      if (
        name === "document_read" &&
        typeof args.operation === "string" &&
        DOCUMENT_INSPECT_OP_SET.has(args.operation)
      )
        throw new McpInputInvalidError(
          options.httpAccess
            ? `Operation '${args.operation}' belongs to document_inspect (in more_tools topic 'reading'); fetch its schema with more_tools and invoke it via call_readonly_tool.`
            : `Operation '${args.operation}' belongs to document_inspect; call document_inspect instead of document_read.`,
        );
      if (
        name === "document_inspect" &&
        typeof args.operation === "string" &&
        DOCUMENT_READ_OP_SET.has(args.operation)
      )
        throw new McpInputInvalidError(
          `Operation '${args.operation}' belongs to document_read; call document_read directly.`,
        );
      if (
        [
          "document_annotate",
          "proofread_build",
          "document_publish_proofread",
          "proofread_save",
        ].includes(name) &&
        args.schema_version !== 2
      )
        throw new ProductOperationError("archive-contract-obsolete");
      if (!validators.has(name)) throw new McpValidationError("unknown-tool");
      const validator = validators.get(name);
      const sized =
        name === "import_bibliography"
          ? (["content", "split by complete records across calls"] as const)
          : name === "add_literatures"
            ? (["text", "split into smaller batches"] as const)
            : undefined;
      if (sized && typeof args[sized[0]] === "string") {
        const n = Buffer.byteLength(args[sized[0]] as string, "utf8");
        if (n > MCP_BIBLIOGRAPHY_CONTENT_MAX_BYTES)
          throw new McpValidationError("invalid-request", [
            {
              path: `$.${sized[0]}`,
              reason: `exceeds UTF-8 byte limit (${n} bytes > ${MCP_BIBLIOGRAPHY_CONTENT_MAX_BYTES} bytes); ${sized[1]}`,
            },
          ]);
      }
      const payloadBytes = Buffer.byteLength(JSON.stringify(args));
      const payloadLimit =
        name === "proofread_save"
          ? MCP_PROOFREAD_SAVE_MAX_BYTES
          : MCP_TOOL_PAYLOAD_MAX_BYTES;
      // Those of `work` hold each of their arguments to its own length.
      const work = AGENT_TOOL_WORK.get(name);
      if (!work && payloadBytes > payloadLimit)
        throw new McpValidationError("invalid-request", [
          {
            path: "$",
            reason: `payload exceeds size limit (${payloadBytes} bytes > ${payloadLimit} bytes); split large inputs across calls`,
          },
        ]);
      if (!work && validator && !validator(args))
        throw new McpValidationError(
          "invalid-request",
          formatAjvErrors(validator.errors),
        );
      const isImageTool =
        name === "proofread_page" ||
        (name === "document_inspect" && args.operation === "resource");
      const client = server.getClientVersion()?.name;
      const actor =
        options.httpAccess?.actor ??
        (client
          ? `mcp:${client.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 80)}`
          : machineActor("mcp"));
      return await withActivity({ actor }, async () =>
        work
          ? work(await reading(), args, signal, { ...options, application })
          : isImageTool
            ? callImageTool(name, args, signal)
            : result(await call(name, args, signal)),
      );
    } catch (error) {
      const corruption = catalogCorruption(error);
      if (corruption)
        return {
          isError: true,
          ...result({
            failure: {
              code: corruption.code,
              maintenance_hint: corruption.maintenance_hint,
              technical_details: { sqlite_code: corruption.sqlite_code },
            },
          }),
        };
      if (error instanceof McpInputInvalidError) return hinted(error.hint);
      if (
        error instanceof DuplicateError &&
        error.code === "duplicate-keep-invalid"
      )
        return hinted(
          "Field 'keep' must match one of the two literature_ids in the specified duplicate pair.",
        );
      const code =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string" &&
        /^[a-z][a-z0-9-]{1,95}$/u.test(error.code)
          ? error.code
          : error instanceof TypeError ||
              error instanceof ContractValidationError
            ? "invalid-request"
            : "operation-failed";
      const validationFields =
        error instanceof McpValidationError && error.fields.length > 0
          ? error.fields
          : error instanceof ContractValidationError
            ? formatContractFields(error, name)
            : undefined;
      return {
        isError: true,
        ...result({
          failure: {
            code,
            ...(error instanceof NoteError && error.details
              ? error.details
              : {}),
            ...(error instanceof MarkError && error.details
              ? error.details
              : {}),
            ...(error instanceof ProcessorQueryError
              ? { fields: error.fields }
              : validationFields && validationFields.length > 0
                ? { fields: validationFields }
                : {}),
            // A document read refusal may say why (layers-unavailable: state, reason).
            ...(error instanceof DocumentReadError && error.details
              ? error.details
              : {}),
            message: formatFailureMessage(code, validationFields),
          },
        }),
      };
    }
  };
  const invokeDiscovery = async (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    key: HeldKey,
  ): Promise<CallToolResult> => {
    try {
      if (stop.signal.aborted) unavailable();
      const validator = discoveryValidators?.get(name);
      if (!validator) throw new McpValidationError("unknown-tool");
      const discoveryBytes = Buffer.byteLength(JSON.stringify(args));
      const discoveryLimit = 10 * 1024 * 1024;
      if (discoveryBytes > discoveryLimit)
        throw new McpValidationError("invalid-request", [
          {
            path: "$",
            reason: `payload exceeds size limit (${discoveryBytes} bytes > ${discoveryLimit} bytes)`,
          },
        ]);
      if (validator && !validator(args))
        throw new McpValidationError(
          "invalid-request",
          formatAjvErrors(validator.errors),
        );
      if (name === "more_tools") return resolveMoreTools(args, toolsByName);
      // call_readonly_tool / call_write_tool / call_tool (alias of call_write_tool):
      // enforce server-side tool+operation classification, then delegate to the normal tool path.
      const targetName = String(args.name);
      if (HTTP_CORE_TOOL_SET.has(targetName))
        throw new McpInputInvalidError(
          `Tool '${targetName}' is a core tool; call it directly instead of via ${name}.`,
        );
      if (HTTP_DISCOVERY_TOOL_SET.has(targetName))
        throw new McpInputInvalidError(
          `Tool '${targetName}' is a discovery tool; call it directly instead of via ${name}.`,
        );
      if (
        !HTTP_ON_DEMAND_TOOL_SET.has(targetName) ||
        !toolsByName.has(targetName)
      )
        throw new McpInputInvalidError(
          `Unknown on-demand tool '${targetName}'. Call more_tools first to inspect available topics and tool names.`,
        );
      const rawTargetArgs = args.arguments ?? {};
      if (
        !rawTargetArgs ||
        typeof rawTargetArgs !== "object" ||
        Array.isArray(rawTargetArgs)
      )
        throw new McpInputInvalidError(
          `Field 'arguments' for '${targetName}' must be a JSON object.`,
        );
      const targetArgs = rawTargetArgs as Record<string, unknown>;
      const needs = classifyMcpToolCall(targetName, targetArgs);
      // For a key that may not do it either way, invokeTool says so instead.
      if (
        name === "call_readonly_tool" &&
        needs &&
        needs !== "read" &&
        agentKeyTierCovers(key.tier, needs)
      ) {
        const op =
          typeof targetArgs.operation === "string"
            ? ` (operation '${targetArgs.operation}')`
            : typeof targetArgs.action === "string"
              ? ` (action '${targetArgs.action}')`
              : "";
        throw new McpInputInvalidError(
          `Tool '${targetName}'${op} is not read-only (tier: ${needs}); call it via call_write_tool instead of call_readonly_tool.`,
        );
      }
      return await invokeTool(targetName, targetArgs, signal, key);
    } catch (error) {
      if (error instanceof McpInputInvalidError) return hinted(error.hint);
      if (error instanceof McpValidationError)
        return {
          isError: true,
          ...result({
            failure: {
              code: error.code,
              ...(error.fields.length > 0 ? { fields: error.fields } : {}),
              message: formatFailureMessage(error.code, error.fields),
            },
          }),
        };
      return {
        isError: true,
        ...result({
          failure: {
            code: "operation-failed",
            message: formatFailureMessage("operation-failed"),
          },
        }),
      };
    }
  };
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const key = options.httpAccess?.key(extra) ?? LOCAL_KEY;
    const execute = async (): Promise<CallToolResult> => {
      const args = request.params.arguments ?? {};
      const name = request.params.name;
      const signal = AbortSignal.any([extra.signal, stop.signal]);
      if (options.httpAccess && HTTP_DISCOVERY_TOOL_SET.has(name))
        return invokeDiscovery(name, args, signal, key);
      return invokeTool(name, args, signal, key);
    };
    const pending = withoutRestartAdmission(execute);
    active.add(pending);
    return pending.finally(() => active.delete(pending));
  });
  const close = (): Promise<void> => {
    closing ??= (async () => {
      stop.abort();
      uploads.close();
      await Promise.allSettled([...active]);
      const opened = await Promise.allSettled([app, query]);
      const failures: unknown[] = [];
      const record = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (error) {
          failures.push(error);
        }
      };
      await record(async () => browser?.close());
      for (const value of options.sharedApplications ? [] : opened)
        if (value.status === "fulfilled" && value.value) {
          const closable = value.value;
          await record(() => closable.close());
        }
      await server.close();
      if (!options.probeSeams?.network) configurationNetwork.close();
      if (failures.length)
        throw new AggregateError(failures, "MCP cleanup failed");
    })();
    return closing;
  };
  return {
    server,
    connect: (transport: Transport) => server.connect(transport),
    /** The calls under way have ended, answered or not. */
    settled: () => Promise.allSettled([...active]),
    close,
  };
}

export async function runMcpStdio(
  options: McpOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  const host = createMcpServer(options);
  let finish = () => {};
  const done = new Promise<void>((r) => (finish = r));
  host.server.onclose = finish;
  process.stdin.once("end", finish);
  signal?.addEventListener("abort", finish, { once: true });
  try {
    await host.connect(new StdioServerTransport());
    if (signal?.aborted) finish();
    await done;
  } finally {
    process.stdin.removeListener("end", finish);
    signal?.removeEventListener("abort", finish);
    await host.close();
  }
}
