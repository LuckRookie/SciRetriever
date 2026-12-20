import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  INTAKE_BIBLIOGRAPHY_FORMATS,
  LIBRARY_SORTS,
  METADATA_FIELDS,
  TRANSLATION_LANGUAGES,
} from "@sciretriever/contracts";
import { CONFIGURATION_SECTIONS } from "../configuration/owner.js";
import { withdrawalTools } from "./intake-withdrawal.js";
import { TASK_READ_SCHEMA } from "./task-read-schema.js";

export const DOCUMENT_READ_OPERATIONS = [
  "describe",
  "outline",
  "layers",
  "slice",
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
const id = {
  type: "string",
  pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$",
};
const hash = { type: "string", pattern: "^[0-9a-f]{64}$" };
const sessionId = { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" };
const epoch = { type: "integer", minimum: 0 };
const positive = { type: "integer", minimum: 1 };
const idList1000 = {
  type: "array",
  items: id,
  minItems: 1,
  maxItems: 1000,
  uniqueItems: true,
};
const nullable = (value: object) => ({ anyOf: [value, { type: "null" }] });
const object = (
  properties: Record<string, object>,
  required = Object.keys(properties),
) => ({
  type: "object" as const,
  properties,
  required,
  additionalProperties: false,
});
const operations = [
  object({
    operation: { const: "parse-documents" },
    request: object(
      {
        literature_id: id,
        asset_id: id,
        asset_sha256: hash,
        profiles: {
          type: "array",
          items: { enum: ["pipeline", "vlm-engine"] },
          minItems: 1,
          maxItems: 2,
          uniqueItems: true,
          description:
            "Defaults to the deployment profile. An explicit other profile is for inspection only and does not form a draft.",
        },
        force: {
          type: "boolean",
          description:
            "Explicitly rerun selected profiles. False reuses matching successful results.",
        },
      },
      ["literature_id", "asset_id", "asset_sha256"],
    ),
  }),
  object({
    operation: { const: "assess-article-identity" },
    request: object({
      schema_version: { const: 1 },
      literature_id: id,
      document_version_id: id,
      representation_sha256: hash,
      metadata_revision: positive,
      metadata_sha256: hash,
      budget: object({
        max_input_bytes: positive,
        max_output_tokens: positive,
      }),
    }),
  }),
  object({
    operation: { const: "build-archive" },
    request: {
      type: "object",
      description:
        "ArchiveBuildRequest: selector, mode, from_step, idempotency_key. mode full first parses, through the configured parser service (MinerU), each part without a raw parse for the deployment profile; legacy-vlm-markdown requires existing raw parses. Parsing the full text includes the translate and layers steps.",
    },
  }),
  object({
    operation: { const: "backfill-tags" },
    request: object({
      tag_ids: {
        type: "array",
        items: id,
        minItems: 1,
        maxItems: 200,
        uniqueItems: true,
      },
    }),
  }),
  object({
    operation: { const: "run-processor" },
    request: {
      type: "object",
      description:
        "A fixed ProcessorInvocation returned by processor submission preparation; uses archive-document or collection-snapshot inputs.",
    },
  }),
];
interface ToolMode {
  readonly readOnly: boolean;
  readonly destructive?: boolean;
  readonly idempotent?: boolean;
  readonly openWorld?: boolean;
}
const writeMode = (
  destructive = false,
  openWorld = false,
  idempotent = false,
): ToolMode => ({ readOnly: false, destructive, openWorld, idempotent });
const WRITE_LOCAL = writeMode();
const WRITE_LOCAL_IDEMPOTENT = writeMode(false, false, true);
const WRITE_EXTERNAL = writeMode(false, true);
const DESTRUCTIVE_LOCAL = writeMode(true);
const DESTRUCTIVE_EXTERNAL = writeMode(true, true);
function tool(
  name: string,
  description: string,
  inputSchema: Tool["inputSchema"],
  mode: true | ToolMode = true,
): Tool {
  const annotations =
    mode === true || mode.readOnly
      ? {
          readOnlyHint: true,
          idempotentHint: mode === true ? true : (mode.idempotent ?? true),
          openWorldHint: mode === true ? false : (mode.openWorld ?? false),
        }
      : {
          readOnlyHint: false,
          destructiveHint: mode.destructive ?? false,
          idempotentHint: mode.idempotent ?? false,
          openWorldHint: mode.openWorld ?? false,
        };
  return { name, description, inputSchema, annotations };
}
const [WP, WW, WR] = withdrawalTools(
  tool,
  object,
  id,
  DESTRUCTIVE_LOCAL,
  WRITE_LOCAL,
);
export const BROWSER_QUERY_TOOLS: readonly Tool[] = [
  tool(
    "runtime_list_tasks",
    "Read tasks with progress {total,done,published?} from the explicitly connected Web runtime. done counts targets with completed, failed or skipped dispositions; published (on archive build tasks) counts targets that completed lane 1. Does not open another Application.",
    object(
      {
        limit: { type: "integer", minimum: 1, maximum: 1000 },
        cursor: text,
        status_group: { enum: ["active", "attention", "ended"] },
      },
      [],
    ),
  ),
  tool(
    "runtime_read_task",
    "Read task detail with progress {total,done,published?} from the explicitly connected Web runtime. published (on archive build tasks) counts targets that completed lane 1.",
    object({ job_id: sessionId }),
  ),
  tool(
    "browser_view",
    "Observe the explicitly connected Workbench runtime, including sessions, current observation, task feedback and control epoch. Watching never pauses the Agent. controlled_by_client reports this connection's authority.",
    object({}),
  ),
  tool(
    "browser_select",
    "Select an existing session for this viewer only; does not take control.",
    object({ session_id: sessionId }),
  ),
  tool(
    "browser_tabs",
    "List pages exposed by the owning controlled Browser runtime.",
    object({}),
  ),
  tool(
    "browser_disconnect",
    "Close this runtime connection and revoke its control lease. Release explicitly before disconnect to return control; disconnect while controlling follows the owner's pause policy.",
    object({}),
    WRITE_LOCAL_IDEMPOTENT,
  ),
];
export const BROWSER_MAINTENANCE_TOOLS: readonly Tool[] = [
  tool(
    "runtime_create_task",
    "Save a task in the connected Web runtime. request uses the same create_task shape. Does not run until runtime_control_task/run.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "runtime_control_task",
    "Run, pause, cancel, resume or retry in the connected Web process. Background execution belongs to that process and can continue after the machine client exits.",
    object({
      job_id: sessionId,
      action: { enum: ["run", "pause", "cancel", "resume", "retry"] },
    }),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "browser_control",
    "Explicitly take, release, pause, resume or cancel an existing Browser session. Requires exact session/article binding and current control_epoch. Stale requests are rejected; no automatic retries.",
    object({
      kind: { enum: ["takeover", "release", "pause", "resume", "cancel"] },
      session_id: sessionId,
      article_id: sessionId,
      control_epoch: epoch,
    }),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "browser_action",
    "Send a controlled OperatorInput after takeover. Copy session/page/document/observation/viewport/epoch from the latest view; request_id supports idempotency. No JavaScript, CDP, cookies or arbitrary page handles.",
    object({
      session_id: sessionId,
      page_id: sessionId,
      document_generation: epoch,
      observation_revision: epoch,
      viewport_revision: epoch,
      control_epoch: epoch,
      request_id: sessionId,
      input: {
        type: "object",
        description:
          "OperatorInput: click-element, click-point, scroll-surface, go-back, wait-for-change, type-text, press-key or stop, with the contract's revision and target fields.",
      },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "browser_guidance",
    "Submit bounded natural-language guidance for the active article. This is an explicit instruction to the running Agent.",
    object({
      guidance_id: sessionId,
      session_id: sessionId,
      article_id: sessionId,
      control_epoch: epoch,
      text: { type: "string", maxLength: 2048 },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "browser_cancel_guidance",
    "Cancel this connection's still-pending guidance.",
    object({ guidance_id: sessionId, session_id: sessionId }),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "browser_activate_tab",
    "Activate a page exposed by the owning Browser runtime.",
    object({ page_id: sessionId }),
    WRITE_EXTERNAL,
  ),
  ...(["accept", "abandon"] as const).map((action) =>
    tool(
      `browser_${action}_candidate`,
      `Explicitly ${action} a current PDF candidate through the existing owner; requires the control lease and exact transfer hash.`,
      object({
        session_id: sessionId,
        control_epoch: epoch,
        sha256: hash,
        transfer_id: sessionId,
      }),
      action === "abandon" ? DESTRUCTIVE_EXTERNAL : WRITE_EXTERNAL,
    ),
  ),
];
export const QUERY_TOOLS: readonly Tool[] = [
  tool(
    "form_drafts_preview",
    "Preview missing or explicitly older-method drafts from existing current raw parses. Returns mutually exclusive paper counts plus process_parts (query selectors omit collection_scope -> collected only; pass collection_scope:'all' to include candidates; echoes effective collection_scope). Read-only: no PDF inspection, draft formation, parser, model or network. Remote Agents use HTTP MCP /mcp; no direct Bearer query route.",
    object(
      {
        selector: { type: "object" },
        include_older_method: { type: "boolean" },
      },
      ["selector"],
    ),
  ),
  tool(
    "intake_batch_status",
    "Read a persisted intake batch without initializing the library or resuming import work.",
    object({ batch_id: id }),
  ),
  tool(
    "intake_batch_report",
    "Read the actual intake report with bounded record pagination.",
    object(
      {
        batch_id: id,
        cursor: nullable({ type: "string", pattern: "^\\d{1,4}:\\d{1,6}$" }),
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      ["batch_id"],
    ),
  ),
  WP,
  tool(
    "processor_runs",
    "List bounded processor runs with actor, source selection, four part-outcome counts and staleness. Filters are conjunctive.",
    object(
      {
        processor_id: text,
        snapshot_id: id,
        literature_id: id,
        literature_query: text,
        stale: { type: "boolean" },
        offset: epoch,
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      [],
    ),
  ),
  tool(
    "literature_results",
    "List all single- and multi-paper processor results involving a literature, with immutable result identity and staleness.",
    object(
      {
        literature_id: id,
        offset: epoch,
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      ["literature_id"],
    ),
  ),
  tool(
    "usage_estimate",
    "Read historical median–P90 token estimates without models or writes. kind=processor with a ProcessorBatchRequest, archive with {selector:SnapshotDefinition}, document-translate with {literature_id,target_language} (the translate step only), bibliography-from-text with {selector:LiteratureRecognizeSelector}, or tags with {operation:backfill|consolidate,tag_ids?}. No history returns unknown; no cost or hard budget is imposed.",
    object(
      {
        kind: {
          type: "string",
          enum: [
            "processor",
            "archive",
            "tags",
            "synthesis",
            "archive-issues",
            "processing",
            "document-translate",
            "bibliography-from-text",
          ],
        },
        request: { type: "object" },
      },
      ["kind", "request"],
    ),
  ),
  tool(
    "task_run",
    "Read a paginated human/agent task projection: fixed run steps, literature titles, actor, usage and result/session links; no model calls.",
    object(
      {
        job_id: text,
        target_id: text,
        member_offset: epoch,
        member_limit: { type: "integer", minimum: 1, maximum: 50 },
        offset: epoch,
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      ["job_id"],
    ),
  ),
  tool(
    "source_statistics",
    "Read source-record aggregates for the last 30 days or all recorded history, with explicit ratio numerators/denominators and recorded_since. Never probes sources or writes the library.",
    object({ range: { enum: ["last-30-days", "all"] } }),
  ),
  tool(
    "intake_batches",
    "Read persistent intake batches. request is {operation:list,request:{limit?,cursor?,states?}} or {operation:get,request:{batch_id}}.",
    object({ request: { type: "object" } }),
  ),
  tool(
    "library_facets",
    "Count direct active tags, author keywords and subject terms over at most 10,000 matching versions. facets_truncated marks limited coverage and rankings; count_truncated marks a limited total. Includes exact keyword-to-tag alias links. scan_incomplete means earlier hits or workset members remain to scan. Pass search_library's next_window_cursor as window_cursor with the same search terms and, for member windows, the same workset.",
    object(
      {
        query: { type: "object" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
        window_cursor: text,
      },
      ["query", "limit"],
    ),
  ),
  tool(
    "acquire_pdf_preview",
    "Preview the frozen PDF acquisition scope. selector is {kind:query,query,sort,limit} or {kind:literatures,literature_ids}.",
    object({ selector: { type: "object" } }),
  ),
  tool(
    "agent_sessions",
    "Read DSH session list, bounded tool history, or revision. Ended histories expire after seven days; viewing never controls agents. operation=list|read|revision, request uses session_id/after/limit for read, job_id/literature_id/status/before/limit for list.",
    object(
      {
        operation: { type: "string", enum: ["list", "read", "revision"] },
        request: { type: "object" },
      },
      ["operation", "request"],
    ),
  ),
  tool(
    "operation_history",
    "Read bounded operation history with authenticated session or machine-entry attribution. No writes or models.",
    object(
      {
        actor: text,
        operation: text,
        after: epoch,
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      [],
    ),
  ),
  tool(
    "snapshots_query",
    "Read frozen archive snapshots (read {snapshot_id,offset,limit,max_bytes}; list {after:null|snapshot_id,limit}; diff {before,after}). Read pages are bounded; follow next_offset. Differences separate membership, content versions and descriptions. No models or implicit recomputation.",
    object({
      operation: { enum: ["read", "list", "diff"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "archive_arrangement",
    "Read a fixed arrangement summary or bounded JSON-UTF8 stream of leaves, breaks, or source-map; deleted content is never a document segment.",
    object(
      {
        schema_version: { const: 2 },
        asset_id: id,
        proofread_id: nullable(id),
        kind: { enum: ["summary", "leaves", "breaks", "source-map", "pages"] },
        visibility: { enum: ["kept", "dropped", "all"] },
        drop_reason: nullable(text),
        page_index: nullable(epoch),
        cursor: nullable(text),
        limit: { type: "integer", minimum: 1, maximum: 200 },
        max_bytes: { type: "integer", minimum: 1024, maximum: 65536 },
      },
      ["schema_version", "asset_id", "proofread_id", "kind"],
    ),
  ),
  tool(
    "archive_query",
    "Read archive status, issues, stats or persisted version events without starting work. Requests: status {literature_id}; issues {reason?,part?,offset?,limit?}; issue-count {} returns {total_count} for unresolved issues on current materials; stats {}; events {after,limit}.",
    object({
      operation: {
        enum: ["status", "issues", "issue-count", "stats", "events"],
      },
      request: { type: "object" },
    }),
  ),
  tool(
    "tags_query",
    "Read the library tag vocabulary (list/search/show/state/changes/undo-preview), literature tag assignments (assignment/assignment-detail), or backfill-preview. Returns paginated items/details with direct usage counts (uses). Read-only.",
    object({
      operation: {
        enum: [
          "list",
          "search",
          "show",
          "state",
          "changes",
          "assignment",
          "assignment-detail",
          "backfill-preview",
          "undo-preview",
        ],
      },
      request: { type: "object" },
    }),
  ),
  tool(
    "metadata_fields",
    "Read accepted metadata with field sources, conflicts and manual locks. Does not run models.",
    object({ literature_id: id }),
    true,
  ),

  tool(
    "document_annotation",
    "Read fixed structure annotation, figures or references in bounded UTF-8 JSON chunks. Concatenate text chunks and parse JSON after continuation=null. Figures output uses one-based pages; all returns the immutable artifact with zero-based pages. Reads never call a model.",
    object({
      document_version_id: id,
      annotation_id: nullable(hash),
      field: { enum: ["all", "figures", "references"] },
      max_bytes: { type: "integer", minimum: 4, maximum: 65536 },
      continuation: nullable(text),
    }),
  ),
  tool(
    "reading_status",
    "Read corrected block source counts, page text-layer coverage and last manual edit for one asset. Rule-normalized blocks count as parser. No writes or models.",
    object({ asset_id: id }),
  ),
  tool(
    "proofread_text",
    "Read immutable corrected Markdown in UTF-8 chunks for editing. Bind subsequent reads and save to the returned proofread_id; no models or writes.",
    object(
      {
        asset_id: id,
        proofread_id: nullable(id),
        start: epoch,
        max_bytes: { type: "integer", minimum: 1024, maximum: 262144 },
      },
      ["asset_id"],
    ),
  ),
  tool(
    "proofread_page",
    "Read an original PDF page or region as MCP image content plus ImageDescription (without model calls or catalog writes). Pages are 0-based (unlike shared_view_query/shared_view_show which use 1-based PDF pages: proofread_page = shared_view_page - 1); images over 2 MiB are resized to <=2000px long edge (PNG if transparent, else JPEG q=85) or return image-too-large.",
    object(
      {
        asset_id: id,
        page: epoch,
        region: {
          anyOf: [
            { type: "array", items: { type: "number" } },
            { type: "null" },
          ],
        },
      },
      ["asset_id", "page"],
    ),
  ),
  tool(
    "proofread_inspect",
    "Read bounded single-source drafts, corrections, unresolved questions and manual locks. No parsing or model calls.",
    object(
      {
        asset_id: id,
        offset: epoch,
        page_offset: epoch,
        page_limit: positive,
        block_id: id,
        limit: positive,
        unresolved_only: { type: "boolean" },
      },
      ["asset_id"],
    ),
  ),
  tool(
    "processor_query",
    "Read saved processor results, four part outcome counts, freshness reasons, records, evidence, collections or exports. Use action results with stale:true to list stale results. Never invokes models. Use action list for processor schemas. For complete large results or exports use action transfer with result_id, content_sha256, format result/json/csv/markdown, max_bytes (4–262144) and continuation null; follow next until null and verify transfer_sha256 on concatenated UTF-8 text.",
    object({
      action: {
        enum: [
          "list",
          "read",
          "results",
          "collections",
          "collection",
          "search",
          "search-collections",
          "query",
          "evidence",
          "export",
          "transfer",
        ],
      },
      request: { type: "object" },
    }),
    true,
  ),
  tool(
    "read_artifact_chunk",
    "Explicitly read a bounded chunk of a catalog-owned primary PDF (kind='primary-pdf'). Start with offset 0 and expected_sha256 null; bind every following chunk to the returned sha256. No server file paths. For document text use document_read; for document resources use document_inspect/resource.",
    object({
      literature_id: id,
      kind: { enum: ["primary-pdf"] },
      expected_sha256: nullable(hash),
      offset: { type: "integer", minimum: 0 },
      max_bytes: { type: "integer", minimum: 1, maximum: 196608 },
    }),
  ),
  tool(
    "export_bibliography",
    "Export selected literature as bibliography text with its hash. Read-only; batch at most 100 IDs, or use smaller batches when response-budget is reported.",
    object({
      literature_ids: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        uniqueItems: true,
        items: id,
      },
      format: { enum: ["bibtex", "biblatex", "ris", "csl-json"] },
    }),
  ),
  tool(
    "status",
    "Read local library readiness and metadata_sources: {topic_search, lookup}, the bibliographic source names in use in the order they are asked (null before the library is ready); use topic_search names as discover_metadata provider_name. Names only, never credentials or addresses. No initialization, recovery or external calls.",
    object({}),
  ),
  tool(
    "index_status",
    "Read index_state (ready/missing/corrupt), the durable queue, current or last operation and rebuild source progress. Reading does not refresh or rebuild. Retry with refresh_index or rebuild_index as appropriate.",
    object({}),
  ),
  tool(
    "filters_query",
    "List saved LibraryQuery conditions and sort keys with missing_folder_id, or export all conditions as sciretriever-filters version 1. operation list|export request {}. Export contains name, query and sort, at most 200 items. Reading does not apply or change them.",
    object({
      operation: { enum: ["list", "export"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "folders_query",
    "Read the folder tree with direct/descendant paper counts, preview folder deletion, or export folders. operation: list ({}), delete-preview ({folder_id}), export ({cursor, limit: 1..1000}). Read-only.",
    object({
      operation: { enum: ["list", "delete-preview", "export"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "library_trash_query",
    "Read recently deleted papers and removed attachments/notes. list request {limit:1..100, cursor:null for first page} returns paper items {literature:{literature_id,identifiers,title,year},deleted_at,deleted_by}; list-attachments request {limit:1..100, cursor:null} returns removed file/link/note items {kind,id,label,literature,removed_at}, newest first; count request {} returns {total_count,attachments_total}. Does not write.",
    object({
      operation: { enum: ["list", "list-attachments", "count"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "duplicates_query",
    "Read candidate duplicate pairs from the latest completed duplicate-scan task ({scan, items, next_cursor}). Skips pairs whose papers were deleted, withdrawn, or merged after scanning. Default limit 50 (max 200). Does not write.",
    object(
      {
        cursor: nullable(text),
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      [],
    ),
  ),
  tool(
    "marks_query",
    "Read one paper's reading marks (highlights, region captures and notes) in reading order, or export them. operation list request {literature_id}; export request {literature_id, format: markdown|json}. Does not write.",
    object({
      operation: { enum: ["list", "export"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "attachments_query",
    "List one paper's primary PDF, notes, file attachments and links, or read a file attachment in bounded chunks (<=192 KiB). list: {literature_id, include_removed?}; read-chunk: {attachment_id, expected_sha256, offset, max_bytes}. Does not write.",
    object({
      operation: { enum: ["list", "read-chunk"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "notes_query",
    "List, read, or export Markdown notes attached to papers. list: {literature_id, include_removed?}; read: {note_id}; export: {literature_id, format: markdown|json}; export-all: {cursor, limit} (byte-budgeted; follow next_cursor to continue large papers). Does not write.",
    object({
      operation: { enum: ["list", "read", "export", "export-all"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "library_counts",
    "Count library quick filters, ignoring statuses and needs_manual_pdf but preserving all other LibraryQuery facets, including has_primary_pdf. full_text counts papers (MetaLiterature) using all current sibling versions; statuses and with_primary_pdf count versions. count_truncated marks a scope limited to 10,000 matching versions. All counts share one read-only snapshot. scan_incomplete means earlier hits or workset members remain to scan. Pass search_library's next_window_cursor as window_cursor with the same search terms and, for member windows, the same workset.",
    object({ query: { type: "object" }, window_cursor: text }, ["query"]),
  ),
  tool(
    "library_exact_count",
    "Calculate exact counts, facets or a search total in one read-only snapshot. Returns snapshot_at. Facets require limit. The request can be cancelled.",
    {
      type: "object",
      oneOf: [
        object({
          kind: { enum: ["counts", "search-total"] },
          query: { type: "object" },
        }),
        object({
          kind: { const: "facets" },
          query: { type: "object" },
          limit: { type: "integer", minimum: 1, maximum: 30 },
        }),
      ],
    },
  ),
  tool(
    "search_library",
    "Search or list existing literature with LibraryQuery filters, sort, and pagination (or legacy text); never triggers discovery or downloads. Set query.deleted: true for recently deleted papers (default sort deleted-desc, includes deleted_at). Non-empty query.text defaults sort to relevance. Returns items, total, cursors, and scan_incomplete.",
    {
      type: "object",
      oneOf: [
        object(
          {
            text: nullable(text),
            limit: { type: "integer", minimum: 1, maximum: 100 },
            cursor: nullable(text),
            window_cursor: text,
          },
          ["text"],
        ),
        object(
          {
            query: {
              type: "object",
              description:
                "LibraryQuery filters: text, title, author, author_orcids, identifiers, publication_year_from/to, venue, publisher, publication_forms, article_kinds, languages, keywords, version_roles, statuses, missing_steps, needs_manual_pdf, has_primary_pdf, needs_metadata, discovery_run_ids, text_levels, has_draft_differences, has_image_only_pages, cited_by_results, has_unfound_citations, collection_scope, folder, recently_opened, deleted.",
            },
            limit: { type: "integer", minimum: 1, maximum: 100 },
            cursor: nullable(text),
            window_cursor: text,
            sort: {
              enum: ["deleted-desc", ...LIBRARY_SORTS],
              description:
                "Sort order. added-desc/asc orders by scope-specific added time (folder > batch/discovery > collected > intake); author/venue/publisher-asc/desc use normalized sort keys with missing values last; scopes over 10,000 rows accept indexed sorts such as added-desc.",
            },
          },
          ["query"],
        ),
      ],
    },
  ),
  tool(
    "read_literature",
    "Read metadata, assets, parse info, software flag (true for computerProgram items with no publication_form, identifiers, or primary PDF), and identity assessment (also works for recently deleted papers, adding deleted_at and deleted_folder_paths). draft_facts describes the primary PDF default; each PDF's default_text carries document_version_id, text_level, and nullable draft_facts. Never starts proofreading; IDs and hashes are stable.",
    object({ literature_id: id }),
  ),
  tool(
    "document_read",
    "Read a parsed paper's summary, outline, reading layers, or bounded text slices (read-only). Operations: describe ({document_version_id, target_language?}), outline ({document_version_id, limit, cursor, annotation_id?}), layers ({document_version_id, part:'overview'|'outline', text?, format?, limit?, cursor?}), slice ({document_version_id, selector, max_bytes, continuation, text?}).",
    object({
      operation: {
        enum: [...DOCUMENT_READ_OPERATIONS],
      },
      request: { type: "object" },
    }),
  ),
  tool(
    "document_inspect",
    "Inspect lower-level document structures, translations, evidence, resources, and audit details on fixed document versions (draft|proofread). Operations: segments ({document_version_id, section_id, limit, cursor, annotation_id?, roles?}), translation ({document_version_id, section_id, limit, cursor, target_language?}), figures/reference-texts ({document_version_id, annotation_id, max_bytes, continuation}), parts ({literature_id, offset, limit}), corrections/draft-differences ({document_version_id, segment_id, max_bytes, continuation}), parsing-status ({literature_id, asset_id}), default ({literature_id, asset_id, asset_sha256}), resources ({document_version_id, limit, cursor}), resource ({document_version_id, resource_id}; returns MCP image content + ImageDescription, max_bytes/continuation not applicable), evidence ({evidence, max_bytes, continuation}), material ({literature_id, asset_id}). Bounded and read-only.",
    object({
      operation: {
        enum: [...DOCUMENT_INSPECT_OPERATIONS],
      },
      request: { type: "object" },
    }),
  ),
  tool(
    "prepare_analysis_inputs",
    "Freeze references to existing primary PDFs and default parsed documents for analysis; return gaps without creating materials. Copy the returned manifest into an explicitly requested analysis task.",
    object({
      literature_ids: {
        type: "array",
        items: id,
        minItems: 1,
        maxItems: 100,
        uniqueItems: true,
      },
    }),
  ),
  tool(
    "search_context",
    "Retrieve existing source or mixed knowledge context (knowledge bundle v4, score_rule=sources-then-current-results-v1; requests accept schema_version 4 or 3). Source-text hits carry text_level=draft|proofread from their verified fixed version. Generated processor-result hits carry freshness=current|stale (with freshness_reasons; current sorts before stale), text_level=draft|proofread|mixed|null, result_coverage={status,scope,covered_inputs,total_inputs}, and structured fields (preserving null values without raw JSON.stringify). Missing vs corrupt result sources use result-source-missing vs result-source-corrupt gaps; pending post-upgrade verification returns hits with result-index-unverified (not complete). Both kinds can return index-stale coverage with verified items and continuation; mixed context keeps per-literature index-stale gaps and material-index-stale summary. Material receipts include current source_revision and active indexed_revision. An index mutation invalidates old cursors and requires a new query. This read-only tool never refreshes/rebuilds an index or generates content.",
    object({
      kind: { enum: ["material", "knowledge"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "read_task",
    "Alias of inspect_task (same arguments and response). Read durable task state, progress {total,done,published?}, paginated targets (default limit 100 via target_cursor/target_limit), result references, failures, bounded acquisition_traces, and paginated events (default event_limit 0; pass event_limit/event_cursor to page events). accepted/queued/running is not a completed scientific result.",
    TASK_READ_SCHEMA,
  ),
  tool(
    "read_article_identity",
    "Read a saved, evidence-linked article assessment and whether it is current. match-supported is an advisory identity judgment, not a scientific correctness guarantee.",
    object({ assessment_id: id }),
  ),
  tool(
    "read_references",
    "Read a page of linked references/citations already stored in the library (no external discovery). request: {literature_id, direction: 'references' | 'cited-by', limit? (default 50), cursor?}. For all parsed reference text entries, use document_inspect with operation='reference-texts'.",
    object({
      request: object(
        {
          literature_id: id,
          direction: { enum: ["references", "cited-by"] },
          limit: positive,
          cursor: nullable(text),
        },
        ["literature_id", "direction"],
      ),
    }),
  ),
  tool(
    "read_reference",
    "Read one existing reference and its supporting observations.",
    object({ reference_id: id }),
  ),
  tool(
    "prepare_extraction",
    "Validate caller-owned extraction spec and freeze existing materials, including a readable default draft. Manifest document items carry text_level=draft|proofread; read their fixed segments and evidence with document_read for the same level and draft basis. request follows ExtractionPreparationRequest. Does not execute an extraction model or create a delivery operation.",
    object({ request: { type: "object" } }),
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
    "list_tasks",
    "List persisted tasks with progress {total,done,published?}, cursor and active/attention/ended filter. done counts targets with completed, failed or skipped dispositions; published (on archive build tasks) counts targets that completed lane 1. Read-only; does not recover or execute tasks.",
    object(
      {
        limit: { type: "integer", minimum: 1, maximum: 1000 },
        cursor: nullable(text),
        status_group: { enum: ["active", "attention", "ended"] },
      },
      [],
    ),
  ),
  tool(
    "inspect_task",
    "Read task progress {total,done,published?}, paginated targets (default target_limit 100, max 1000; pass target_cursor from next_target_cursor), results, skipped (including skipped_reason such as software-item), failures, paginated events (default event_limit 0 so events are omitted until requested via event_limit 1-500 and event_cursor from next_event_cursor), acquisition_traces, policy and budget. published (on archive build tasks) counts targets that completed lane 1; acquisition_traces_truncated flags the bounded source history. Read-only, including tasks created from Web/CLI.",
    TASK_READ_SCHEMA,
  ),
  tool(
    "configuration_apply_state",
    "Read configuration apply lifecycle state; configuration-only processes are unmanaged.",
    object({}),
  ),
  tool(
    "configuration_sources",
    "Read all 15 source capabilities, presence, saved/effective routes and safe recent test results. No external requests.",
    object({}),
  ),
  tool(
    "configuration_read",
    "Read the supported ordinary configuration and revision from the fixed user home. No secret values or external probes.",
    object({}),
  ),
  tool(
    "configuration_status",
    "Read local configuration, credential-presence readiness and acquisition_routes (effective runtime or null, pending selection, restart difference). No external requests.",
    object({}),
  ),
  tool(
    "configuration_preview",
    "Validate a complete ordinary configuration candidate and show changed fields against baseline revision; does not publish. Supply exactly one of payload (TOML) or configuration (typed projection).",
    object(
      { baseline: text, payload: text, configuration: { type: "object" } },
      ["baseline"],
    ),
  ),
];
export const MAINTENANCE_TOOLS: readonly Tool[] = [
  tool(
    "form_drafts",
    "Freeze and start a durable draft backfill task from existing raw parses. selector is the same query/literatures scope as PDF acquisition (for query selectors, omitting collection_scope targets collected papers only; pass collection_scope:'all' to include candidates; receipt echoes collection_scope); include_older_method defaults false. Does not parse, archive, call models or use network. Returns a saved job with goal draft and scope; inspect_task gives progress and per-part results, control_task can cancel. Committed drafts survive cancellation.",
    object(
      {
        selector: { type: "object" },
        include_older_method: { type: "boolean" },
        idempotency_key: text,
      },
      ["selector", "idempotency_key"],
    ),
    WRITE_LOCAL,
  ),
  tool(
    "configuration_apply",
    "Apply a saved binding in a managed runtime. Configuration-only processes return unmanaged and do not stop themselves.",
    object({
      request_id: id,
      runtime_id: sessionId,
      target_binding_revision: hash,
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "configuration_apply_cancel",
    "Cancel an uncommitted apply request in its owning managed runtime.",
    object({ request_id: id, runtime_id: sessionId }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "configuration_source_save",
    "Save exactly one source. Secret fields are replace/clear only; test_after_save explicitly authorizes the fixed probe. Partial publications enumerate committed fields.",
    object({
      source: {
        enum: [
          "web-of-science",
          "crossref",
          "semantic-scholar",
          "arxiv",
          "openalex",
          "europe-pmc",
          "elsevier",
          "springer",
          "datacite",
          "core",
          "opencitations",
          "unpaywall",
          "wiley",
          "sci-hub",
          "plos",
        ],
      },
      baseline: text,
      parameters: {
        anyOf: [
          object({ action: { const: "keep" } }),
          object({ action: { const: "reset" } }),
          object({ action: { const: "set" }, value: { type: "object" } }),
        ],
      },
      credentials: {
        type: "array",
        maxItems: 8,
        items: {
          anyOf: [
            object({ field: text, action: { const: "clear" } }),
            object({
              field: text,
              action: { const: "replace" },
              value: { type: "string", minLength: 1, maxLength: 65536 },
            }),
          ],
        },
      },
      test_after_save: { type: "boolean" },
    }),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "configuration_source_selection",
    "Save one exact metadata/PDF selection; Auto has no provider list. No probes.",
    object({
      baseline: text,
      domain: { enum: ["metadata", "pdf"] },
      selection: object({
        mode: { enum: ["auto", "custom"] },
        providers: {
          type: "array",
          maxItems: 15,
          uniqueItems: true,
          items: text,
        },
      }),
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "configuration_source_test",
    "Explicitly test one source on its fixed fixture; no library writes.",
    object({ source: text, source_revision: text, request_id: id }),
    WRITE_EXTERNAL,
  ),
  tool(
    "configuration_source_test_all",
    "Explicitly test configured sources serially, using shared access budgets.",
    object({
      catalog_revision: text,
      request_id: id,
      scope: { const: "configured" },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "proofread_save",
    "Save schema 2 Markdown only when its source map uniquely decomposes edits into leaf-local corrections. Supply the expected arrangement and manual revision. No model calls; mapping conflicts do not publish.",
    object(
      {
        literature_id: id,
        asset_id: id,
        proofread_id: id,
        schema_version: { const: 2 },
        expected_arrangement_id: hash,
        expected_manual_revision: epoch,
        markdown: text,
      },
      [
        "schema_version",
        "literature_id",
        "asset_id",
        "proofread_id",
        "expected_arrangement_id",
        "expected_manual_revision",
        "markdown",
      ],
    ),
    DESTRUCTIVE_LOCAL,
  ),

  tool(
    "filters_manage",
    "Save library conditions: create {name,query,sort}; rename {filter_id,name}; update {filter_id,query,sort}; delete {filter_id}; import {items:[{name,query,sort}]}. Names are normalized, unique and at most 128 UTF-16 units; at most 200 filters. Import reports each item and is idempotent. See FilterOperation.",
    object({
      operation: { enum: ["create", "rename", "update", "delete", "import"] },
      request: { type: "object" },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "folders_manage",
    "Explicit folder create, rename, move, delete, add or remove. Deleting a subtree only removes membership, never papers. Member batches allow at most 1000 IDs. See FolderOperation contract.",
    object({
      operation: {
        enum: ["create", "rename", "move", "delete", "add", "remove"],
      },
      request: { type: "object" },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "marks_manage",
    "Create, update, delete, restore, or place reading marks (highlights, regions, notes) on a paper. create: {literature_id, kind: highlight|region, color: yellow|blue|green|red|purple, note?, quote?, pdf?, document?}; update: {mark_id, ...}; delete/restore: {mark_id}; place: {mark_id, target, similarity, method}.",
    object({
      operation: { enum: ["create", "update", "delete", "restore", "place"] },
      request: { type: "object" },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "attachments_manage",
    "Add, rename, update, remove, restore, or promote (set-primary) file and link attachments on a collected paper. File upload uses upload-begin -> upload-append -> add-file (<=192 KiB chunks, <=200 MiB file, <=500 active items per paper). set-primary swaps a valid PDF attachment with the primary PDF.",
    object({
      operation: {
        enum: [
          "upload-begin",
          "upload-append",
          "add-file",
          "add-link",
          "rename",
          "update-link",
          "remove",
          "restore",
          "set-primary",
        ],
      },
      request: { type: "object" },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "notes_manage",
    "Create, update, remove, or restore Markdown notes on a collected paper. create: {literature_id, title?, body}; update: {note_id, expected_revision, title?, body?} (returns 409 note-revision-conflict on mismatch); remove/restore: {note_id}.",
    object({
      operation: { enum: ["create", "update", "remove", "restore"] },
      request: { type: "object" },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "library_trash_manage",
    "Move papers to recently deleted (delete) or restore them (restore). selector: {kind:'literatures', literature_ids: 1..1000 unique IDs}. Soft-deletes only (no permanent deletion) and refuses if any paper has an active task. Returns {operation, target_count, changed}.",
    object({
      operation: { enum: ["delete", "restore"] },
      selector: object({
        kind: { const: "literatures" },
        literature_ids: {
          type: "array",
          minItems: 1,
          maxItems: 1000,
          uniqueItems: true,
          items: id,
        },
      }),
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "duplicates_scan",
    "Start or reuse the single background duplicate-scan task across visible literatures; returns {job_id}. Read-only over literature facts, offline, no model calls. Read results with duplicates_query after the task finishes.",
    object({}),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "duplicates_merge",
    "Merge one suspected duplicate pair from the latest scan, keeping literature keep and moving the other into recently deleted. Merges observations, folders, manual tags, supplementary assets, missing primary PDF, library collection, and same-sha256 marks; records duplicates-merge in operation history.",
    object({
      pair_id: text,
      keep: id,
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "reading_open",
    "Explicitly record opening a paper for shared recent reading history. Queries themselves never update history.",
    object({ literature_id: id }),
    WRITE_LOCAL,
  ),
  tool(
    "collect_literatures",
    "Collect selected literature versions. Pass literature IDs or a library query (omitting collection_scope on an unfiltered query targets collected papers only; pass collection_scope:'candidates' or 'all' to collect candidates). Reports target_count, newly_collected, and effective collection_scope for query selectors.",
    object({
      selector: {
        oneOf: [
          object({
            kind: { const: "literatures" },
            literature_ids: { type: "array", minItems: 1, items: id },
          }),
          object({ kind: { const: "query" }, query: { type: "object" } }),
        ],
      },
    }),
    WRITE_LOCAL,
  ),
  tool(
    "uncollect_literatures",
    "Remove selected literature versions from the library; they become candidates again and leave every folder. Bibliography, sources, files, full text, annotations, tags, reading history and batches stay. Same selector as collect_literatures (omitting collection_scope on an unfiltered query targets collected papers only; pass collection_scope:'all' to include candidates). Reports target_count, removed, folder_members_removed, and effective collection_scope for query selectors.",
    object({
      selector: {
        oneOf: [
          object({
            kind: { const: "literatures" },
            literature_ids: { type: "array", minItems: 1, items: id },
          }),
          object({ kind: { const: "query" }, query: { type: "object" } }),
        ],
      },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "snapshot_rename",
    "Set a snapshot display name independently of its immutable content. Empty or null name restores the generated label.",
    object({ snapshot_id: id, name: nullable(text) }),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "snapshot_create",
    "Freeze READY literature IDs with their corrected part versions and descriptions. Supply {kind:'literatures',literature_ids} or {kind:'query',query:LibraryQuery} (omitting collection_scope on an unfiltered query targets collected papers only; pass collection_scope:'all' to include candidates; receipt echoes effective collection_scope). Reports non-ready exclusions, never builds or analyzes them.",
    object(
      {
        name: nullable(text),
        kind: { enum: ["literatures", "query"] },
        literature_ids: { type: "array", items: id },
        query: { type: "object" },
      },
      ["kind"],
    ),
    WRITE_LOCAL,
  ),
  tool(
    "archive_arrangement_edit",
    "Restore or reassign leaves with explicit version/CAS and human locks. Does not call a model.",
    object({
      schema_version: { const: 2 },
      literature_id: id,
      asset_id: id,
      expected_proofread_id: id,
      expected_arrangement_id: hash,
      expected_manual_revision: epoch,
      changes: {
        type: "array",
        minItems: 1,
        maxItems: 200,
        items: object({
          kind: { enum: ["restore", "assign"] },
          leaf_id: id,
          target: { type: "object" },
          presentation: { type: "object" },
        }),
      },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "archive_manage",
    "Build, resume, or resolve full-text archiving issues. build: {schema_version:2, selector, mode:'full'|'legacy-vlm-markdown', from_step:null|step, idempotency_key} (for query selectors, omitting collection_scope targets collected papers only; pass collection_scope:'all' to include candidates; receipt echoes collection_scope); resume: {literature_id}; resolve: {issue_ids, resolution:'redo'|'acknowledge'} (redo merges per paper and returns {job}; acknowledge returns {issues}).",
    object({
      operation: { enum: ["build", "resume", "resolve"] },
      request: { type: "object" },
    }),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "translate_document",
    "Translate one paper's proofread full text into a language on request: queues a task that runs only the archive translate step on the current content version, reusing earlier units of the same language, and calls the configured translation model. Returns {literature_id,target_language,outcome:queued|skipped,state,job}; skipped when that content already has a complete or same-language translation; refused with translation-needs-proofread without a proofread full text, or archive-busy while archiving runs. Estimate first with usage_estimate kind=document-translate. Follow the job with task_run. A language other than the library default is recorded as its own step translate-<code in lower case> (e.g. translate-ja, translate-zh-hant), with its own issues that never affect readiness; the library default stays in translate.",
    object({
      literature_id: id,
      target_language: { enum: TRANSLATION_LANGUAGES.map((l) => l.code) },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "tags_manage",
    "Explicitly change/undo the vocabulary, assign or lock literature tags, build tags from corrected main-document evidence, consolidate, or backfill. Requires expected revisions for edits. Run tags_query backfill-preview before executing backfill. Main themes only; compounds require literal title/abstract support; no conditions, reagents or publication-kind tags. Automation respects manual locks. Uses the shared DSH runtime for model work.",
    object({
      operation: {
        enum: ["change", "assign", "lock", "build", "consolidate", "backfill"],
      },
      request: { type: "object" },
    }),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "archive_references",
    "Explicitly resolve existing corrected main-paper references against the local library. Preserves unmatched text; does not query providers, download, parse or call models.",
    object({ literature_id: id, document_version_id: id, annotation_id: hash }),
    WRITE_LOCAL,
  ),
  tool(
    "metadata_edit",
    "Explicitly edit and lock metadata fields or unlock fields, with an expected metadata revision. Does not run models or archive the paper.",
    object({
      literature_id: id,
      expected_revision: positive,
      set: {
        type: "array",
        items: object({ field: { enum: [...METADATA_FIELDS] }, value: {} }),
      },
      unlock: { type: "array", items: { enum: [...METADATA_FIELDS] } },
    }),
    DESTRUCTIVE_LOCAL,
  ),

  tool(
    "document_annotate",
    "Deterministically derive annotation schema 2 from a fixed arranged document. Requires its arrangement ID; never calls a model. Old classification requests are obsolete.",
    object({
      schema_version: { const: 2 },
      document_version_id: id,
      arrangement_id: hash,
    }),
    WRITE_LOCAL,
  ),

  tool(
    "document_publish_proofread",
    "Explicitly publish a complete immutable proofreading version as the default readable document. Read document_inspect/default first and supply its current revision as expected_default_revision, including when the current default is a draft; null means no default. On publication-conflict, read default again, check the current proofreading input and retry with the returned revision. An accepted fixed version is retained even if the default CAS fails. No parser or model call.",
    object({
      schema_version: { const: 2 },
      literature_id: id,
      asset_id: id,
      proofread_id: id,
      expected_default_revision: nullable({ type: "integer", minimum: 1 }),
    }),
    WRITE_LOCAL,
  ),
  tool(
    "proofread_build",
    "Proofread retained leaves of an already accepted arrangement, page by page. Does not arrange, parse or fetch. Old unbound raw-draft requests are obsolete.",
    object({
      schema_version: { const: 2 },
      asset_id: id,
      arrangement_id: hash,
      retry_page_indexes: nullable({
        type: "array",
        items: epoch,
        maxItems: 10000,
        uniqueItems: true,
      }),
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "submit_processor",
    "Enqueue an explicitly chosen processor on READY corrected archive documents or a frozen snapshot. Single-paper processors cannot consume other results or raw parsing. Reuse depends on selected content versions, processor, spec and model; description edits do not invalidate single-paper results. Collection map results are reused; no automatic rebuild. Returns a durable job; use read_task for progress.",
    object({ request: { type: "object" } }),
    WRITE_EXTERNAL,
  ),
  tool(
    "rebuild_processor_index",
    "Explicitly rebuild processor search projections from verified immutable results.",
    object({ result_ids: { type: ["array", "null"], items: id } }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "retain_extraction",
    "Validate the complete external candidate through extraction delivery, then explicitly retain its content and evidence beyond receipt expiry.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "begin_pdf_upload",
    "Reserve a connection-local disk-spooled PDF upload without a file-size ceiling. Expires after 10 minutes or disconnect; no file paths. Supply full byte size/hash and optional file_name before bounded chunks. Does not publish literature.",
    object(
      {
        literature_id: id,
        sha256: hash,
        byte_size: {
          type: "integer",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
        },
        file_name: nullable({ type: "string", minLength: 1, maxLength: 1024 }),
      },
      ["literature_id", "sha256", "byte_size"],
    ),
    WRITE_LOCAL,
  ),
  tool(
    "append_pdf_upload",
    "Append a canonical base64 chunk at the exact byte offset. Identical already-received chunks may be retried. Does not publish literature.",
    object({
      upload_id: id,
      offset: { type: "integer", minimum: 0 },
      bytes_base64: { type: "string", maxLength: 262144 },
    }),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "commit_pdf_upload",
    "Explicitly consume a complete hash-verified upload and accept it through the legacy manual-PDF receipt owner. PDF validation and primary-asset conflicts still apply. Inspect literature after ambiguous publication failure; the upload handle is consumed.",
    object({ upload_id: id }),
    WRITE_LOCAL,
  ),
  tool(
    "supplement_pdf_upload",
    "Consume a complete hash-verified upload and attach it as the existing literature's primary PDF through intake supplement. Returns {batch_id, file}: status is uploaded when missing, existing when the primary PDF has the same sha256, or attached when different (keeping the existing primary PDF untouched and storing the uploaded PDF as an attachment). Moves a candidate literature into the library. Available on HTTP MCP and on stdio MCP --maintenance.",
    object({ upload_id: id }),
    WRITE_LOCAL,
  ),
  tool(
    "discard_pdf_upload",
    "Discard an unfinished connection-local upload. Accepted immutable assets are unaffected.",
    object({ upload_id: id }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "submit_processing",
    "Submit explicitly USER-REQUESTED processing of EXISTING fixed materials. Operations are independent frozen targets, not an implicit dependency pipeline. Omit parse-documents profiles to use the deployment profile; another explicit profile is for inspection and does not participate in proofreading. Parsing returns per-profile raw outcomes and a separate draft result; draft failure never invalidates a successful raw parse. Use result IDs to submit a later stage. Persists an idempotent job, then starts it in this process; returns its ID immediately. Read_task provides results. No implicit discovery or download.",
    object({
      schema_version: { const: 1 },
      idempotency_key: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" },
      operations: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: { oneOf: operations },
      },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "acquire_pdf",
    "Submit USER-REQUESTED PDF acquisition for explicit literature IDs using configured public/API/Browser routes. Software items (software: true) are settled immediately as skipped (software-item) before any channel. Returns a durable job reference, not a PDF-success claim.",
    object({
      literature_ids: {
        type: "array",
        items: id,
        minItems: 1,
        maxItems: 100,
        uniqueItems: true,
      },
      idempotency_key: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "discover_metadata",
    "Start a durable topic discovery task and immediately return {job_id}. Omit providers to use the configured default sources (optional scan_limit applies per default source). Saves metadata only; never downloads PDFs. Read progress, source_results, and counts via inspect_task or read_task.",
    object(
      {
        query: text,
        year_from: nullable(positive),
        year_to: nullable(positive),
        scan_limit: positive,
        providers: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          items: object({
            provider_name: text,
            scan_limit: { type: "integer", minimum: 1 },
          }),
        },
      },
      ["query"],
    ),
    WRITE_EXTERNAL,
  ),
  tool(
    "control_task",
    "Explicitly run, pause, cancel, resume or retry a durable job. Resume/retry preserves completed targets. A stopped stdio process performs no background work; reopen and explicitly run/retry. Remote model calls cannot be guaranteed exactly once after a crash.",
    object({
      job_id: text,
      action: { enum: ["run", "pause", "cancel", "resume", "retry"] },
    }),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "import_bibliography",
    "Synchronously import bibliography text without PDF acquisition. Pass UTF-8 content (<=786,432 bytes; serialized arguments <=1,052,672 bytes; split larger files by complete records) and optional format (bibtex, biblatex, ris, csl-json, endnote-tagged, endnote-xml, noteexpress) or file_name. Returns intake_batch_id and created/matched/rejected counts.",
    object(
      {
        format: {
          enum: [...INTAKE_BIBLIOGRAPHY_FORMATS],
        },
        content: { type: "string", maxLength: 786432 },
        file_name: nullable({ type: "string", minLength: 1, maxLength: 1024 }),
      },
      ["content"],
    ),
    WRITE_LOCAL,
  ),
  tool(
    "add_literatures",
    "Add papers synchronously by DOI/URL/arXiv/PMID/title (text <=786,432 UTF-8 bytes or lines <=200) with optional folder_ids (<=100 existing folders), or from one parsed reference (from_reference: {literature_id, reference_id, doi?}; no folder_ids). Queries configured metadata sources only (no model/PDF). Returns added/not_added or {outcome, literature_id, batch_id, title}.",
    object(
      {
        text: { type: "string", minLength: 1, maxLength: 786432 },
        lines: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          items: { type: "string", maxLength: 8192 },
        },
        folder_ids: { type: "array", maxItems: 100, items: id },
        from_reference: object(
          {
            literature_id: id,
            reference_id: text,
            doi: text,
          },
          ["literature_id", "reference_id"],
        ),
      },
      [],
    ),
    WRITE_EXTERNAL,
  ),
  tool(
    "recognize_literatures",
    "Explicitly re-read the saved primary PDF of literatures marked needs-metadata and recognize them with intake rules and configured bibliographic sources; when a paper still remains unrecognized and an analysis model is configured, sends the opening pages' text to the model. Never downloads PDFs. Pass literature IDs or {kind:'needs-metadata'} for every marked paper with a PDF (at most 10,000). Returns the durable task; refused with pdf-reader-missing when this server cannot read PDFs.",
    object({
      selector: {
        oneOf: [
          object({
            kind: { const: "literatures" },
            literature_ids: idList1000,
          }),
          object({ kind: { const: "needs-metadata" } }),
        ],
      },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "lookup_metadata",
    "Start a durable metadata lookup task for 1-1000 existing literature_ids through configured sources and immediately return {job_id}; never downloads PDFs. Read progress and counts via inspect_task or read_task.",
    object(
      {
        literature_ids: idList1000,
        scan_limit: positive,
      },
      ["literature_ids"],
    ),
    WRITE_EXTERNAL,
  ),
  tool(
    "discover_citations",
    "Start a durable citation expansion task for seed_literature_id or 1-1000 seed_literature_ids (direction defaults to both: references, cited-by, or both) and immediately return {job_id}. Saves metadata/relations only; never downloads PDFs. Read progress via inspect_task.",
    object(
      {
        seed_literature_id: id,
        seed_literature_ids: idList1000,
        direction: {
          enum: ["references", "cited-by", "both"],
          default: "both",
        },
        max_depth: {
          type: "integer",
          minimum: 0,
          maximum: 32,
          default: 1,
          description: "Expansion depth; defaults to 1.",
        },
        result_limit: nullable({
          type: "integer",
          minimum: 1,
          description:
            "Optional run-wide result limit; omitted or null means unlimited.",
        }),
        scan_limit: nullable({
          type: "integer",
          minimum: 1,
          description:
            "Optional per-source run-wide scan limit; omitted or null means unlimited.",
        }),
      },
      [],
    ),
    WRITE_EXTERNAL,
  ),
  tool(
    "intake_batch_rename",
    "Rename one intake batch; null restores its default label.",
    object({
      batch_id: id,
      label: nullable({ type: "string", minLength: 1, maxLength: 120 }),
    }),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  WW,
  WR,
  tool(
    "create_task",
    "Save a durable Web-compatible task without executing it. request is {kind: processing, request: ProcessingTaskRequest}, {kind: metadata, idempotency_key, request: MetadataTaskRequest (providers optional)}, or {kind: acquire-pdf|parse-documents, idempotency_key, selector, policy?} (for query selectors, omitting collection_scope targets collected papers only; pass collection_scope:'all' to include candidates; receipt echoes collection_scope). Scoped parsing selects only primary PDFs without the current deployment parse. Call control_task run explicitly after inspecting the saved scope.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "refresh_index",
    "Schedule incremental index refresh in the existing background queue and immediately return IndexRefreshStatus. No download, parse or model calls.",
    object({}),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "rebuild_index",
    "Rebuild the source index from existing material. By default waits and returns the generation receipt; background:true queues it and returns IndexRefreshStatus. Does not download or parse.",
    object({ background: { type: "boolean" } }, []),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "rebuild_library_search",
    "Rewrite every literature's library search row (titles, authors, keywords) with the current text rule, a page per short write transaction; waits and returns {literatures}. index_status reports library_search_rule_current. Does not download, parse or call models.",
    object({}),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "verify_index",
    "Explicitly verify all indexed source text, SQLite structure, FTS postings and whole-generation hashes. Does not rebuild, download or parse. Rebuild if verification reports corruption.",
    object({}),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "verify_catalog",
    "Explicitly verify the complete SQLite catalog layout, integrity, foreign keys and stored retrieval certificates. Works without a built retrieval index. Does not repair or read artifact contents.",
    object({}),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "verify_projections",
    "Verify full processor result/collection projections on the long read lane and clear upgrade reconciliation if clean. Does not rebuild.",
    object({}),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "create_extraction",
    "Create a delivery operation from a previously prepared caller spec and fixed manifest. Does not perform automatic extraction.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "submit_extraction",
    "Validate and deliver caller-produced evidence-linked candidates. request follows ExtractionSubmission; retain idempotency keys on retry.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "close_extraction",
    "Explicitly close a delivery operation.",
    object({ operation_id: text }),
    WRITE_LOCAL_IDEMPOTENT,
  ),
  tool(
    "cancel_extraction",
    "Explicitly cancel a delivery operation without reverting accepted facts.",
    object({ operation_id: text }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "cleanup_extractions",
    "Explicitly clean expired extraction handoff data using the extraction owner's retention rules.",
    object({ limit: { type: "integer", minimum: 1, maximum: 1000 } }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "configuration_publish",
    "Explicitly publish selected ordinary configuration sections with baseline CAS. Supply exactly one of payload (TOML) or configuration. Existing runtimes retain startup configuration; restart them to apply changes.",
    object(
      {
        baseline: text,
        sections: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { enum: [...CONFIGURATION_SECTIONS] },
        },
        payload: text,
        configuration: { type: "object" },
      },
      ["baseline", "sections"],
    ),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "configuration_credential",
    "Explicitly set/remove a credential through the configuration owner. Never reads or returns secret values. edit uses namespace model/source/mineru/proxy, target, kind keep/remove/set and value (model/mineru/proxy) or fields (source) only for set. Proxy authentication is bound to the saved network.proxy origin.",
    object({ baseline: text, edit: { type: "object" } }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "configuration_probe",
    "Explicitly test one configured capability. May contact external services, consume quota or launch the controlled Browser; does not write literature.",
    object({
      owner: {
        enum: [
          "proxy",
          "provider",
          "model",
          "search",
          "download",
          "parse",
          "analyze",
          "browser-model",
          "browser-site",
          "all",
        ],
      },
      target: nullable(text),
      image: { type: "boolean" },
    }),
    WRITE_EXTERNAL,
  ),
];

/** HTTP MCP only (no open Web pages exist over stdio). */
export const SHARED_VIEW_TOOLS: readonly Tool[] = [
  tool(
    "shared_view_query",
    "Read the shared view of open Web workbench pages ({enabled, views, shows}). Call first when the user refers to 'this paper', 'this paragraph', 'here', or their current selection; rely on current=true. Returns IDs and anchors only (PDF page numbers are 1-based; convert with proofread_page = shared_view_page - 1 for 0-based proofread_page). Records the last-read timestamp in memory for the user's shared-view settings; makes no library writes.",
    object({}),
    true,
  ),
  tool(
    "shared_view_show",
    "Send a waiting 'show to person' item to open Web pages (opens only on user click; returns {show_id, open_pages}). Pass note (1-200 chars) and target: {kind:'literature', literature_id, location?} (PDF page numbers in location are 1-based; proofread_page = shared_view_page - 1), {kind:'scope', folder_id|batch_id|filter_id|query}, or {kind:'address', address}.",
    object({
      target: { type: "object" },
      note: { type: "string", minLength: 1, maxLength: 200 },
    }),
    WRITE_LOCAL,
  ),
];

export interface HttpOnDemandTopic {
  readonly topic:
    | "reading"
    | "organize"
    | "intake"
    | "tasks"
    | "processing"
    | "extraction"
    | "proofread"
    | "configuration"
    | "maintenance";
  readonly title: string;
  readonly summary: string;
  readonly tools: readonly string[];
}

/** Single source of truth for HTTP MCP core tools (ADR 0078). */
export const HTTP_CORE_TOOL_NAMES: readonly string[] = [
  "status",
  "search_library",
  "read_literature",
  "document_read",
  "read_references",
  "marks_query",
  "marks_manage",
  "shared_view_query",
  "shared_view_show",
  "folders_query",
  "folders_manage",
  "tags_query",
  "collect_literatures",
  "uncollect_literatures",
  "library_trash_manage",
  "add_literatures",
  "import_bibliography",
  "intake_batches",
  "intake_batch_status",
  "discover_metadata",
  "discover_citations",
  "acquire_pdf_preview",
  "acquire_pdf",
  "archive_manage",
  "list_tasks",
  "inspect_task",
  "export_bibliography",
] as const;

/** Single source of truth for HTTP MCP on-demand topics (ADR 0078). */
export const HTTP_ON_DEMAND_TOPICS: readonly HttpOnDemandTopic[] = [
  {
    topic: "reading",
    title: "阅读与全文",
    summary:
      "Inspect document segments, translations, figures, reference texts, evidence, artifacts, reading history, and archive state.",
    tools: [
      "document_inspect",
      "document_annotation",
      "search_context",
      "read_artifact_chunk",
      "read_reference",
      "reading_open",
      "reading_status",
      "archive_query",
      "archive_references",
      "archive_arrangement",
      "read_article_identity",
    ],
  },
  {
    topic: "organize",
    title: "整理",
    summary:
      "Manage tags, saved filters, metadata edits, trash listing, exact/faceted library counts, recognition, duplicate scanning/merging, and document structure edits.",
    tools: [
      "tags_manage",
      "filters_query",
      "filters_manage",
      "metadata_edit",
      "metadata_fields",
      "library_trash_query",
      "library_counts",
      "library_facets",
      "library_exact_count",
      "recognize_literatures",
      "operation_history",
      "document_annotate",
      "archive_arrangement_edit",
      "duplicates_scan",
      "duplicates_query",
      "duplicates_merge",
      "attachments_query",
      "attachments_manage",
      "notes_query",
      "notes_manage",
    ],
  },
  {
    topic: "intake",
    title: "入库",
    summary:
      "Read intake batch reports, rename, withdraw or restore batches, look up missing bibliography, and upload or supplement PDFs over MCP.",
    tools: [
      "intake_batch_report",
      "intake_batch_rename",
      WP.name,
      WW.name,
      WR.name,
      "lookup_metadata",
      "begin_pdf_upload",
      "append_pdf_upload",
      "supplement_pdf_upload",
      "discard_pdf_upload",
      "commit_pdf_upload",
    ],
  },
  {
    topic: "tasks",
    title: "任务",
    summary:
      "Read task details/runs, create or control durable jobs, and estimate token/model usage.",
    tools: [
      "read_task",
      "task_run",
      "control_task",
      "create_task",
      "usage_estimate",
    ],
  },
  {
    topic: "processing",
    title: "加工与翻译",
    summary:
      "Run or query processors, manage snapshots, translate proofread documents on request, and prepare analysis inputs.",
    tools: [
      "processor_query",
      "submit_processor",
      "processor_runs",
      "literature_results",
      "submit_processing",
      "snapshot_create",
      "snapshot_rename",
      "snapshots_query",
      "translate_document",
      "prepare_analysis_inputs",
    ],
  },
  {
    topic: "extraction",
    title: "提取",
    summary:
      "Prepare, deliver, inspect, retain, close, cancel, or clean up structured extraction handoffs and form drafts.",
    tools: [
      "prepare_extraction",
      "create_extraction",
      "submit_extraction",
      "read_extraction",
      "read_extraction_receipt",
      "close_extraction",
      "cancel_extraction",
      "retain_extraction",
      "cleanup_extractions",
      "form_drafts",
      "form_drafts_preview",
    ],
  },
  {
    topic: "proofread",
    title: "校订",
    summary:
      "Build, inspect, edit, save, and publish proofread document versions.",
    tools: [
      "proofread_build",
      "proofread_inspect",
      "proofread_page",
      "proofread_save",
      "proofread_text",
      "document_publish_proofread",
    ],
  },
  {
    topic: "configuration",
    title: "配置",
    summary:
      "Inspect, preview, publish, apply, or probe library configuration, sources, credentials, source statistics, and agent sessions.",
    tools: [
      "configuration_status",
      "configuration_read",
      "configuration_sources",
      "configuration_source_selection",
      "configuration_source_save",
      "configuration_source_test",
      "configuration_source_test_all",
      "configuration_credential",
      "configuration_probe",
      "configuration_preview",
      "configuration_publish",
      "configuration_apply",
      "configuration_apply_state",
      "configuration_apply_cancel",
      "source_statistics",
      "agent_sessions",
    ],
  },
  {
    topic: "maintenance",
    title: "维护",
    summary:
      "Refresh, rebuild, or verify search indexes and SQLite catalog integrity.",
    tools: [
      "rebuild_index",
      "rebuild_library_search",
      "rebuild_processor_index",
      "refresh_index",
      "verify_catalog",
      "verify_index",
      "verify_projections",
      "index_status",
    ],
  },
] as const;

export const HTTP_CORE_TOOL_SET: ReadonlySet<string> = new Set(
  HTTP_CORE_TOOL_NAMES,
);
export const HTTP_ON_DEMAND_TOPIC_MAP: ReadonlyMap<string, HttpOnDemandTopic> =
  new Map(HTTP_ON_DEMAND_TOPICS.map((entry) => [entry.topic, entry]));
export const HTTP_ON_DEMAND_TOOL_SET: ReadonlySet<string> = new Set(
  HTTP_ON_DEMAND_TOPICS.flatMap((entry) => entry.tools),
);

/** HTTP MCP discovery tools (ADR 0078); never listed or offered over stdio. */
export const HTTP_DISCOVERY_TOOLS: readonly Tool[] = [
  tool(
    "more_tools",
    "List on-demand MCP tool topics or fetch full definitions for one topic. Call with {} to list all 9 topics and tool names; pass {topic} to get full schemas and annotations, then call any tool via call_tool. Read-only.",
    object({ topic: text }, []),
    true,
  ),
  tool(
    "call_tool",
    "Call one on-demand (non-core) MCP tool by name with its arguments object. Fetch definitions via more_tools first. Core tools must be called directly. Runs the same validation, errors, and audit recording as direct calls.",
    object({ name: text, arguments: { type: "object" } }, ["name"]),
    DESTRUCTIVE_EXTERNAL,
  ),
];
export const HTTP_DISCOVERY_TOOL_SET: ReadonlySet<string> = new Set(
  HTTP_DISCOVERY_TOOLS.map((item) => item.name),
);

/** Fail fast at startup if the ADR 0078 catalog drifts from declared tools. */
function assertHttpCatalogIntegrity(): void {
  const declared = new Set(
    [...QUERY_TOOLS, ...MAINTENANCE_TOOLS, ...SHARED_VIEW_TOOLS].map(
      (item) => item.name,
    ),
  );
  const seen = new Set<string>();
  const register = (name: string) => {
    if (!declared.has(name))
      throw new Error(`HTTP MCP catalog references undeclared tool: ${name}`);
    if (seen.has(name))
      throw new Error(`HTTP MCP catalog lists tool more than once: ${name}`);
    seen.add(name);
  };
  for (const name of HTTP_CORE_TOOL_NAMES) register(name);
  for (const entry of HTTP_ON_DEMAND_TOPICS)
    for (const name of entry.tools) register(name);
  for (const name of declared)
    if (!seen.has(name))
      throw new Error(`Declared MCP tool missing from HTTP catalog: ${name}`);
}
assertHttpCatalogIntegrity();
