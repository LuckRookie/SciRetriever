import type { AgentKeyTier } from "@sciretriever/contracts";
import { blank } from "./agent-arguments.js";

/**
 * What tier of key each MCP tool, with its sub-operation, needs (ADR 0085).
 * The key check of every call and `call_readonly_tool` both read it; intake
 * HTTP routes declare theirs in `workbench/key-tier.ts`.
 *
 * Network, models and parsing need `network-process`. The exception is what an
 * import does for itself: asking the bibliographic sources about the paper, and
 * one model reading of an unrecognized PDF's first pages.
 */

interface McpToolAccessRule {
  /** For whatever no narrower rule names. */
  readonly default: AgentKeyTier;
  /** Argument property that says which operation it is. */
  readonly operationField?: "operation" | "action" | "do";
  readonly byOperation?: Readonly<Record<string, AgentKeyTier>>;
  /** For what depends on more than the operation's name. */
  readonly resolve?: (
    args: Readonly<Record<string, unknown>>,
  ) => AgentKeyTier | undefined;
}

const READ = "read";
const LOCAL = "organize-intake";
const HIGHEST = "network-process";

/** Done when nothing else is said, and only reads. */
const unsaid = ({ do: doing }: Readonly<Record<string, unknown>>) =>
  blank(doing) ? READ : undefined;
/**
 * Without a code these mostly tell what would be done. What they begin at once,
 * a few PDFs or a short search, they check themselves where it begins.
 */
const agreed: McpToolAccessRule = Object.freeze({
  default: HIGHEST,
  resolve: ({ confirm }: Readonly<Record<string, unknown>>) =>
    blank(confirm) ? READ : undefined,
});

const controlTask: McpToolAccessRule = Object.freeze({
  default: HIGHEST,
  operationField: "action",
  byOperation: Object.freeze({ pause: LOCAL, cancel: LOCAL }),
});

const MCP_TOOL_ACCESS_TABLE: Readonly<
  Record<string, AgentKeyTier | McpToolAccessRule>
> = Object.freeze({
  // Read-only library, document, knowledge, task, intake, and public configuration queries.
  status: READ,
  configuration_status: READ,
  configuration_read: READ,
  search_library: READ,
  read: READ,
  find: READ,
  check_quote: READ,
  look: READ,
  manuscript: READ,
  read_literature: READ,
  document_read: READ,
  document_inspect: READ,
  document_annotation: READ,
  read_references: READ,
  read_reference: READ,
  read_article_identity: READ,
  read_artifact_chunk: READ,
  search_context: READ,
  search_unified: READ,
  prepare_analysis_inputs: READ,
  export: READ,
  export_bibliography: READ,
  library_counts: READ,
  library_facets: READ,
  library_exact_count: READ,
  library_trash_query: READ,
  folders_query: READ,
  filters_query: READ,
  tags_query: READ,
  marks_query: READ,
  attachments_query: READ,
  notes_query: READ,
  metadata_fields: READ,
  reading_status: READ,
  duplicates_query: READ,
  archive_query: READ,
  archive_arrangement: READ,
  proofread_text: READ,
  proofread_page: READ,
  proofread_inspect: READ,
  processor_query: READ,
  processor_runs: READ,
  literature_results: READ,
  snapshots_query: READ,
  prepare_extraction: READ,
  read_extraction: READ,
  read_extraction_receipt: READ,
  form_drafts_preview: READ,
  acquire_pdf_preview: READ,
  intake_batches: READ,
  intake_batch_status: READ,
  intake_batch_report: READ,
  intake_batch_withdrawal_preview: READ,
  list_tasks: READ,
  inspect_task: READ,
  read_task: READ,
  task_run: READ,
  usage_estimate: READ,
  source_statistics: READ,
  operation_history: READ,
  agent_sessions: READ,
  index_status: READ,
  shared_view_query: READ,
  // They change nothing in the library: one line on the person's open page.
  show: READ,
  shared_view_show: READ,
  runtime_list_tasks: READ,
  runtime_read_task: READ,
  browser_view: READ,
  browser_select: READ,
  browser_tabs: READ,

  // Local organization, offline draft/proofread/extraction writes, and local intake.
  organize: LOCAL,
  add: LOCAL,
  annotate: LOCAL,
  suggest: LOCAL,
  folders_manage: LOCAL,
  filters_manage: LOCAL,
  marks_manage: LOCAL,
  attachments_manage: LOCAL,
  notes_manage: LOCAL,
  reading_open: LOCAL,
  collect_literatures: LOCAL,
  uncollect_literatures: LOCAL,
  library_trash_manage: LOCAL,
  duplicates_scan: LOCAL,
  duplicates_merge: LOCAL,
  metadata_edit: LOCAL,
  snapshot_create: LOCAL,
  snapshot_rename: LOCAL,
  archive_arrangement_edit: LOCAL,
  archive_references: LOCAL,
  document_annotate: LOCAL,
  document_publish_proofread: LOCAL,
  proofread_save: LOCAL,
  form_drafts: LOCAL,
  import_bibliography: LOCAL,
  add_literatures: LOCAL,
  intake_batch_rename: LOCAL,
  intake_batch_withdraw: LOCAL,
  intake_batch_restore: LOCAL,
  begin_pdf_upload: LOCAL,
  append_pdf_upload: LOCAL,
  commit_pdf_upload: LOCAL,
  supplement_pdf_upload: LOCAL,
  discard_pdf_upload: LOCAL,
  create_extraction: LOCAL,
  submit_extraction: LOCAL,
  close_extraction: LOCAL,
  cancel_extraction: LOCAL,
  retain_extraction: LOCAL,
  cleanup_extractions: LOCAL,

  // Operation-sensitive write/network/model tools.
  folders: Object.freeze({
    default: LOCAL,
    operationField: "do",
    byOperation: Object.freeze({ list: READ }),
    resolve: unsaid,
  }),
  jobs: Object.freeze({
    default: HIGHEST,
    operationField: "do",
    byOperation: Object.freeze({ show: READ, pause: LOCAL, cancel: LOCAL }),
    resolve: unsaid,
  }),
  tags_manage: Object.freeze({
    default: HIGHEST,
    operationField: "operation",
    byOperation: Object.freeze({
      change: LOCAL,
      assign: LOCAL,
      add: LOCAL,
      remove: LOCAL,
      promote: LOCAL,
      lock: LOCAL,
    }),
  }),
  archive_manage: Object.freeze({
    default: HIGHEST,
    resolve: ({ operation, request }: Readonly<Record<string, unknown>>) =>
      operation === "resolve" &&
      (request as { resolution?: unknown } | null | undefined)?.resolution ===
        "acknowledge"
        ? LOCAL
        : undefined,
  }),
  control_task: controlTask,
  get: agreed,
  discover: agreed,
  process: agreed,
  runtime_control_task: controlTask,

  // External network discovery, PDF acquisition, model execution, and controlled Browser.
  discover_metadata: HIGHEST,
  discover_citations: HIGHEST,
  lookup_metadata: HIGHEST,
  acquire_pdf: HIGHEST,
  recognize_literatures: HIGHEST,
  translate_document: HIGHEST,
  proofread_build: HIGHEST,
  submit_processor: HIGHEST,
  submit_processing: HIGHEST,
  // Only saved, but it is what a paid task is made of.
  create_task: HIGHEST,
  runtime_create_task: HIGHEST,
  browser_disconnect: HIGHEST,
  browser_control: HIGHEST,
  browser_action: HIGHEST,
  browser_guidance: HIGHEST,
  browser_cancel_guidance: HIGHEST,
  browser_activate_tab: HIGHEST,
  browser_accept_candidate: HIGHEST,
  browser_abandon_candidate: HIGHEST,

  // Index and catalog maintenance: local, but heavy work for the machine.
  refresh_index: HIGHEST,
  rebuild_index: HIGHEST,
  rebuild_library_search: HIGHEST,
  rebuild_processor_index: HIGHEST,
  verify_index: HIGHEST,
  verify_catalog: HIGHEST,
  verify_projections: HIGHEST,
});

/** The tier a call needs, by its tool and arguments; null for a tool not in the table. */
export function classifyMcpToolCall(
  toolName: string,
  args: Readonly<Record<string, unknown>> = {},
): AgentKeyTier | null {
  if (!Object.hasOwn(MCP_TOOL_ACCESS_TABLE, toolName)) return null;
  const rule = MCP_TOOL_ACCESS_TABLE[toolName]!;
  if (typeof rule === "string") return rule;
  const { operationField: field, byOperation = {} } = rule,
    operation = field && args[field];
  return (
    rule.resolve?.(args) ??
    (typeof operation === "string" && Object.hasOwn(byOperation, operation)
      ? byOperation[operation]!
      : rule.default)
  );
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
