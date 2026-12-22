/**
 * Single source of truth for MCP tool + sub-operation access classification.
 * Shared by HTTP on-demand dispatch (`call_readonly_tool` vs `call_write_tool` / `call_tool`)
 * and future API key tier enforcement (1-D2: read / organize-intake / network-process / admin).
 */

type McpAccessTier = "read" | "organize-intake" | "network-process" | "admin";

type McpAccessEffect = "read" | "write" | "network" | "model";

interface McpToolClassification {
  readonly tier: McpAccessTier;
  readonly effects: readonly McpAccessEffect[];
}

interface McpToolAccessRule {
  /** Default / fail-closed tier when no narrower operation rule matches. */
  readonly default: McpToolClassification;
  /** Argument property inspected for sub-operation classification. */
  readonly operationField?: "operation" | "action" | "do";
  /** Per-operation rules when a tool mixes tiers across sub-operations. */
  readonly byOperation?: Readonly<Record<string, McpToolClassification>>;
  /** Optional refined classifier when sub-operation depends on nested request fields. */
  readonly resolve?: (
    args: Readonly<Record<string, unknown>>,
  ) => McpToolClassification | undefined;
}

const READ: McpToolClassification = Object.freeze({
  tier: "read",
  effects: Object.freeze(["read"] as const),
});
const WRITE_LOCAL: McpToolClassification = Object.freeze({
  tier: "organize-intake",
  effects: Object.freeze(["write"] as const),
});
const WRITE_NETWORK: McpToolClassification = Object.freeze({
  tier: "network-process",
  effects: Object.freeze(["write", "network"] as const),
});
const WRITE_MODEL: McpToolClassification = Object.freeze({
  tier: "network-process",
  effects: Object.freeze(["write", "model"] as const),
});
const WRITE_NETWORK_MODEL: McpToolClassification = Object.freeze({
  tier: "network-process",
  effects: Object.freeze(["write", "network", "model"] as const),
});
const WRITE_TASK_ENQUEUE: McpToolClassification = Object.freeze({
  tier: "network-process",
  effects: Object.freeze(["write"] as const),
});
const ADMIN_LOCAL: McpToolClassification = Object.freeze({
  tier: "admin",
  effects: Object.freeze(["write"] as const),
});

const fixed = (classification: McpToolClassification): McpToolAccessRule =>
  Object.freeze({ default: classification });

const readOnly = fixed(READ);
const organizeLocal = fixed(WRITE_LOCAL);
const networkWrite = fixed(WRITE_NETWORK);
const modelWrite = fixed(WRITE_MODEL);
const networkModelWrite = fixed(WRITE_NETWORK_MODEL);
const adminWrite = fixed(ADMIN_LOCAL);

function readNestedString(
  args: Readonly<Record<string, unknown>>,
  parent: string,
  child: string,
): string | undefined {
  const container = args[parent];
  if (!container || typeof container !== "object" || Array.isArray(container))
    return undefined;
  const value = (container as Record<string, unknown>)[child];
  return typeof value === "string" ? value : undefined;
}

const MCP_TOOL_ACCESS_TABLE: Readonly<Record<string, McpToolAccessRule>> =
  Object.freeze({
    // Read-only library, document, knowledge, task, intake, and public configuration queries.
    status: readOnly,
    configuration_status: readOnly,
    configuration_read: readOnly,
    search_library: readOnly,
    read: readOnly,
    find: readOnly,
    check_quote: readOnly,
    look: readOnly,
    read_literature: readOnly,
    document_read: readOnly,
    document_inspect: readOnly,
    document_annotation: readOnly,
    read_references: readOnly,
    read_reference: readOnly,
    read_article_identity: readOnly,
    read_artifact_chunk: readOnly,
    search_context: readOnly,
    search_unified: readOnly,
    prepare_analysis_inputs: readOnly,
    export_bibliography: readOnly,
    library_counts: readOnly,
    library_facets: readOnly,
    library_exact_count: readOnly,
    library_trash_query: readOnly,
    folders_query: readOnly,
    filters_query: readOnly,
    tags_query: readOnly,
    marks_query: readOnly,
    attachments_query: readOnly,
    notes_query: readOnly,
    metadata_fields: readOnly,
    reading_status: readOnly,
    duplicates_query: readOnly,
    archive_query: readOnly,
    archive_arrangement: readOnly,
    proofread_text: readOnly,
    proofread_page: readOnly,
    proofread_inspect: readOnly,
    processor_query: readOnly,
    processor_runs: readOnly,
    literature_results: readOnly,
    snapshots_query: readOnly,
    prepare_extraction: readOnly,
    read_extraction: readOnly,
    read_extraction_receipt: readOnly,
    form_drafts_preview: readOnly,
    acquire_pdf_preview: readOnly,
    intake_batches: readOnly,
    intake_batch_status: readOnly,
    intake_batch_report: readOnly,
    intake_batch_withdrawal_preview: readOnly,
    list_tasks: readOnly,
    inspect_task: readOnly,
    read_task: readOnly,
    task_run: readOnly,
    usage_estimate: readOnly,
    source_statistics: readOnly,
    operation_history: readOnly,
    agent_sessions: readOnly,
    index_status: readOnly,
    shared_view_query: readOnly,
    runtime_list_tasks: readOnly,
    runtime_read_task: readOnly,
    browser_view: readOnly,
    browser_select: readOnly,
    browser_tabs: readOnly,

    // Local organization, offline draft/proofread/extraction writes, and local intake.
    show: organizeLocal,
    shared_view_show: organizeLocal,
    folders_manage: organizeLocal,
    filters_manage: organizeLocal,
    marks_manage: organizeLocal,
    attachments_manage: organizeLocal,
    notes_manage: organizeLocal,
    reading_open: organizeLocal,
    collect_literatures: organizeLocal,
    uncollect_literatures: organizeLocal,
    library_trash_manage: organizeLocal,
    duplicates_scan: organizeLocal,
    duplicates_merge: organizeLocal,
    metadata_edit: organizeLocal,
    snapshot_create: organizeLocal,
    snapshot_rename: organizeLocal,
    archive_arrangement_edit: organizeLocal,
    archive_references: organizeLocal,
    document_annotate: organizeLocal,
    document_publish_proofread: organizeLocal,
    proofread_save: organizeLocal,
    form_drafts: organizeLocal,
    import_bibliography: organizeLocal,
    intake_batch_rename: organizeLocal,
    intake_batch_withdraw: organizeLocal,
    intake_batch_restore: organizeLocal,
    begin_pdf_upload: organizeLocal,
    append_pdf_upload: organizeLocal,
    commit_pdf_upload: organizeLocal,
    supplement_pdf_upload: organizeLocal,
    discard_pdf_upload: organizeLocal,
    create_extraction: organizeLocal,
    submit_extraction: organizeLocal,
    close_extraction: organizeLocal,
    cancel_extraction: organizeLocal,
    retain_extraction: organizeLocal,
    cleanup_extractions: organizeLocal,

    // Operation-sensitive write/network/model tools.
    // Listing only reads, and is what is done when nothing else is said.
    folders: Object.freeze({
      default: WRITE_LOCAL,
      operationField: "do",
      byOperation: Object.freeze({ list: READ }),
      resolve: ({ do: doing }: Readonly<Record<string, unknown>>) =>
        [undefined, null, ""].includes(doing as string) ? READ : undefined,
    }),
    tags_manage: Object.freeze({
      default: WRITE_MODEL,
      operationField: "operation",
      byOperation: Object.freeze({
        change: WRITE_LOCAL,
        assign: WRITE_LOCAL,
        lock: WRITE_LOCAL,
        build: WRITE_MODEL,
        consolidate: WRITE_MODEL,
        backfill: WRITE_MODEL,
      }),
    }),
    archive_manage: Object.freeze({
      default: WRITE_NETWORK_MODEL,
      operationField: "operation",
      byOperation: Object.freeze({
        build: WRITE_NETWORK_MODEL,
        resume: WRITE_NETWORK_MODEL,
      }),
      resolve: (args: Readonly<Record<string, unknown>>) => {
        if (args.operation !== "resolve") return undefined;
        return readNestedString(args, "request", "resolution") === "acknowledge"
          ? WRITE_LOCAL
          : WRITE_NETWORK_MODEL;
      },
    }),
    control_task: Object.freeze({
      default: WRITE_NETWORK_MODEL,
      operationField: "action",
      byOperation: Object.freeze({
        pause: WRITE_LOCAL,
        cancel: WRITE_LOCAL,
        run: WRITE_NETWORK_MODEL,
        resume: WRITE_NETWORK_MODEL,
        retry: WRITE_NETWORK_MODEL,
      }),
    }),
    runtime_control_task: Object.freeze({
      default: WRITE_NETWORK_MODEL,
      operationField: "action",
      byOperation: Object.freeze({
        pause: WRITE_LOCAL,
        cancel: WRITE_LOCAL,
        run: WRITE_NETWORK_MODEL,
        resume: WRITE_NETWORK_MODEL,
        retry: WRITE_NETWORK_MODEL,
      }),
    }),

    // External network discovery, PDF acquisition, model execution, and controlled Browser.
    add_literatures: networkWrite,
    discover_metadata: networkWrite,
    discover_citations: networkWrite,
    lookup_metadata: networkWrite,
    acquire_pdf: networkWrite,
    recognize_literatures: networkModelWrite,
    translate_document: modelWrite,
    proofread_build: modelWrite,
    submit_processor: modelWrite,
    submit_processing: networkModelWrite,
    create_task: fixed(WRITE_TASK_ENQUEUE),
    runtime_create_task: fixed(WRITE_TASK_ENQUEUE),
    browser_disconnect: networkWrite,
    browser_control: networkWrite,
    browser_action: networkWrite,
    browser_guidance: networkWrite,
    browser_cancel_guidance: networkWrite,
    browser_activate_tab: networkWrite,
    browser_accept_candidate: networkWrite,
    browser_abandon_candidate: networkWrite,

    // Index and catalog maintenance.
    refresh_index: adminWrite,
    rebuild_index: adminWrite,
    rebuild_library_search: adminWrite,
    rebuild_processor_index: adminWrite,
    verify_index: adminWrite,
    verify_catalog: adminWrite,
    verify_projections: adminWrite,
  });

/**
 * Classify an MCP tool call by tool name plus its concrete sub-operation arguments.
 * Returns null if the tool is not registered in the classification table (fail-closed).
 */
export function classifyMcpToolCall(
  toolName: string,
  args: Readonly<Record<string, unknown>> = {},
): McpToolClassification | null {
  if (!Object.hasOwn(MCP_TOOL_ACCESS_TABLE, toolName)) return null;
  const rule = MCP_TOOL_ACCESS_TABLE[toolName]!;
  const resolved = rule.resolve?.(args);
  if (resolved) return resolved;
  if (rule.operationField && rule.byOperation) {
    const op = args[rule.operationField];
    if (typeof op === "string" && Object.hasOwn(rule.byOperation, op))
      return rule.byOperation[op]!;
  }
  return rule.default;
}

/** Fail fast at startup if any declared MCP tool is missing from or stale in the access table. */
export function assertMcpAccessTableComplete(
  declaredToolNames: Iterable<string>,
): void {
  const declared = new Set(declaredToolNames);
  for (const name of declared)
    if (!Object.hasOwn(MCP_TOOL_ACCESS_TABLE, name))
      throw new Error(`MCP access table missing declared tool: ${name}`);
  for (const name of Object.keys(MCP_TOOL_ACCESS_TABLE))
    if (!declared.has(name))
      throw new Error(`MCP access table references undeclared tool: ${name}`);
}
