import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  INTAKE_BIBLIOGRAPHY_FORMATS,
  LIBRARY_SORTS,
  METADATA_FIELDS,
  TRANSLATION_LANGUAGES,
} from "@sciretriever/contracts";
import {
  TAG_MANAGE_OPERATIONS,
  TAG_QUERY_OPERATIONS,
} from "../entry/tag-operations.js";
import { withdrawalTools } from "./intake-withdrawal.js";
import { TASK_READ_SCHEMA } from "./task-read-schema.js";
import { DEFAULT_CITATION_RESULT_LIMIT } from "./discovery-args.js";
import { assertMcpAccessTableComplete } from "./access-classification.js";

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
    "Read frozen archive snapshots (read {snapshot_id,offset,limit,max_bytes}; list {after:null|snapshot_id,limit}; diff {before,after}). Snapshot headers include min_material_level ('text'|'proofread'). Read pages are bounded; follow next_offset. Differences separate membership, content versions and descriptions. No models or implicit recomputation.",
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
    "Read library tags (list/search with optional controlled boolean filter, show/state/changes/undo-preview), literature tag assignments (assignment/assignment-detail), or backfill-preview. Returns paginated items/details with controlled flag and direct usage counts (uses). Read-only.",
    object({
      operation: { enum: [...TAG_QUERY_OPERATIONS] },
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
    "Read saved processor results (including persisted input_text_level: draft|proofread|mixed|null), four part outcome counts, freshness reasons, records, evidence, collections or exports. Use action results with stale:true to list stale results. Never invokes models. Use action list for processor schemas and min_material_level. For complete large results or exports use action transfer with result_id, content_sha256, format result/json/csv/markdown, max_bytes (4–262144) and continuation null; follow next until null and verify transfer_sha256 on concatenated UTF-8 text.",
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
    "Read folders with direct/descendant counts, preview deletion, or export. list: {name?, limit?, cursor?} (substring filter + pagination); delete-preview: {folder_id}; export: {cursor, limit: 1..1000}. Read-only.",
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
    "Count library quick filters for a LibraryQuery (ignoring statuses, needs_manual_pdf, and min_material_level). full_text counts papers across sibling versions; statuses, with_primary_pdf, and overlapping material_levels ({original, text, proofread}) count versions. count_truncated/scan_incomplete mark bounded scopes; pass next_window_cursor as window_cursor.",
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
    "Search or list existing literature with LibraryQuery filters, sort, and pagination (or legacy text); never triggers discovery or downloads. Each item includes default text document_version_id (or null). Non-empty query.text defaults sort to relevance. query.deleted: true lists recently deleted papers. Returns items, total, cursors.",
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
                "LibraryQuery filters: text, title, author, author_orcids, identifiers, publication_year_from/to, venue, publisher, publication_forms, article_kinds, languages, keywords, version_roles, statuses, missing_steps, needs_manual_pdf, min_material_level (original|text|proofread), has_primary_pdf, needs_metadata, discovery_run_ids, text_levels, has_draft_differences, has_image_only_pages, cited_by_results, has_unfound_citations, collection_scope, folder, recently_opened, deleted.",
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
    "Read metadata, assets, parse info, software flag, status (ARCHIVING=lane 1, READY=complete), lane2_running, identity assessment, draft_facts, and each PDF's default_text. Omits raw metadata_observations by default (reports metadata_observations_count; pass include:['observations'] to include). Works for deleted papers. Never starts proofreading.",
    object(
      {
        literature_id: id,
        include: {
          type: "array",
          items: { enum: ["observations"] },
          uniqueItems: true,
        },
      },
      ["literature_id"],
    ),
  ),
  tool(
    "document_read",
    "Read a parsed paper's summary, outline, reading layers, bounded slices, or locate a quote (read-only). Accepts document_version_id or literature_id (resolves default readable text and echoes document.document_version_id). Operations: describe, outline, layers (overview = paper overview + section summaries; outline = paged points), slice, locate ({quote, prefix?, suffix?}).",
    object({
      operation: {
        enum: [...DOCUMENT_READ_OPERATIONS],
      },
      request: { type: "object" },
    }),
  ),
  tool(
    "document_inspect",
    "Inspect lower-level document structures, translations, evidence, resources, and audit details on fixed document versions (draft|proofread). Operations: segments ({document_version_id, section_id, limit, cursor, annotation_id?, roles?}), translation ({document_version_id, section_id, limit, cursor, target_language?}), figures ({document_version_id, annotation_id, max_bytes, continuation}), reference-texts ({document_version_id|literature_id, annotation_id?, limit?, cursor?}; paged JSON items), parts ({literature_id, offset, limit}), corrections/draft-differences ({document_version_id, segment_id, max_bytes, continuation}), parsing-status ({literature_id, asset_id}), default ({literature_id, asset_id, asset_sha256}), resources ({document_version_id, limit, cursor}), resource ({document_version_id, resource_id}; returns MCP image content + ImageDescription, max_bytes/continuation not applicable), evidence ({evidence, max_bytes, continuation}), material ({literature_id, asset_id}). Bounded and read-only.",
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
    "Search source text (kind:'material') or mixed source + processor results (kind:'knowledge'). Only request.query is required; defaults: scope collected library (pass scope.collection_scope:'all' for candidates), default versions, budget 20 items / 32 KiB. Follows continuation; validation errors report field paths. Read-only.",
    object({
      kind: { enum: ["material", "knowledge"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "search_unified",
    "Unified RRF search across bibliography, full-text passages, and processor results. request: {query, kinds?: ['bibliography','passage','result'], scope? (default collection_scope:'collected'; filters: literature_ids, folder, tags, min_material_level, text_levels, has_primary_pdf, statuses, year/language/form/kind), limit?: 1-50, cursor?}. Read-only.",
    object({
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
    "Read task progress {total,done,published?}, paginated targets (target_limit default 100, max 1000; target_cursor), results, skipped, failures, paginated events (event_limit default 0, pass 1-500 + event_cursor), acquisition_traces, policy and budget. published counts archive lane-1 completions. Read-only, including Web/CLI tasks.",
    TASK_READ_SCHEMA,
  ),
  tool(
    "configuration_read",
    "Read the sanitized public configuration snapshot and revision (model capabilities, source modes, parsing profile, language/tag/concurrency settings). Never returns credentials, secrets, private service/proxy URLs, or server filesystem paths; no external probes.",
    object({}),
  ),
  tool(
    "configuration_status",
    "Read local configuration, credential-presence readiness and acquisition_routes (effective runtime or null, pending selection, restart difference). No external requests.",
    object({}),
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
    "Create, update, delete, restore, or place reading marks. create: {literature_id, kind: highlight|region, color, note?, quote?, prefix?/suffix?, pdf?, document?, document_version_id?}; highlights with quote only are positioned server-side (returns candidates if ambiguous, error + closest if not found). update/delete/restore/place unchanged.",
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
    "Remove selected papers from the library back to candidates and drop folder memberships (bibliography, files, text, marks and tags stay). Pass literature_ids or a LibraryQuery (omitting collection_scope on an unfiltered query targets collected papers only; pass 'all' to include candidates). Reports target_count, removed, folder_members_removed and effective collection_scope.",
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
    "Freeze literature IDs meeting min_material_level ('text'|'proofread', default 'proofread') with their part versions and descriptions, independent of organization READY status. Supply {kind:'literatures',literature_ids,min_material_level?} or {kind:'query',query:LibraryQuery,min_material_level?} (omitting collection_scope on an unfiltered query targets collected papers only; pass collection_scope:'all' to include candidates; receipt echoes effective collection_scope). Reports exclusions with missing material tier (needs-text/needs-proofread), never builds or analyzes them.",
    object(
      {
        name: nullable(text),
        kind: { enum: ["literatures", "query"] },
        min_material_level: { enum: ["text", "proofread"] },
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
    "Build, resume, or resolve full-text archiving issues. Estimate first with usage_estimate (kind=archive or archive-issues). build: {schema_version:2,selector,mode:'full'|'legacy-vlm-markdown',from_step:null|step,idempotency_key} (query omits collection_scope -> collected; 'all' for candidates); resume: {literature_id}; resolve: {issue_ids,resolution:'redo'|'acknowledge'}.",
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
    "Manage tags: manual add/remove without evidence (reusing names or creating free tags), assign/lock (keeps model origin/evidence), change/promote/merge/undo vocabulary, or model build/consolidate/backfill (evidence required; run backfill-preview and usage_estimate kind=tags first). Main themes only; compounds need literal title/abstract support; no conditions/reagents/pub-kinds.",
    object({
      operation: { enum: [...TAG_MANAGE_OPERATIONS] },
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
    "Proofread retained leaves of an already accepted arrangement, page by page. Calls the proofreading model (estimate full-text archiving usage with usage_estimate kind=archive). Does not arrange, parse or fetch. Old unbound raw-draft requests are obsolete.",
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
    "Enqueue a processor on documents meeting its min_material_level (text|proofread, independent of READY) or a snapshot. Estimate first with usage_estimate (kind=processor). Gaps report needs-text/needs-proofread; results record input_text_level (draft|proofread|mixed). Reuse follows content versions, processor, spec, model; returns a job (use task_run/inspect_task).",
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
    "Submit explicitly USER-REQUESTED processing of EXISTING fixed materials. Estimate token usage first with usage_estimate (kind=processing). Operations are independent frozen targets, not an implicit dependency pipeline. Omit parse-documents profiles to use the deployment profile; another explicit profile is for inspection and does not participate in proofreading. Parsing returns per-profile raw outcomes and a separate draft result; draft failure never invalidates a successful raw parse. Use result IDs to submit a later stage. Persists an idempotent job, then starts it in this process; returns its ID immediately. inspect_task or task_run provides results. No implicit discovery or download.",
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
    "Start a durable topic discovery task and immediately return {job_id, scan_limit?, providers} with effective per-source scan limits. Omit providers to use configured default sources (optional scan_limit applies per default source). Saves metadata only; never downloads PDFs. Track via inspect_task or task_run.",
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
    "Explicitly run, pause, cancel, resume or retry a durable job. Estimate model usage with usage_estimate before running or retrying paid tasks. Resume/retry preserves completed targets. A stopped stdio process performs no background work; reopen and explicitly run/retry. Remote model calls cannot be guaranteed exactly once after a crash.",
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
    "Explicitly re-read the saved primary PDF of literatures marked needs-metadata and recognize them with intake rules and configured bibliographic sources; when a paper still remains unrecognized and an analysis model is configured, sends the opening pages' text to the model (estimate first with usage_estimate kind=bibliography-from-text). Never downloads PDFs. Pass literature IDs or {kind:'needs-metadata'} for every marked paper with a PDF (at most 10,000). Returns the durable task; refused with pdf-reader-missing when this server cannot read PDFs.",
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
    "Start a durable citation expansion task for seed_literature_id or 1-1000 seed_literature_ids (direction defaults to both; result_limit defaults to 200, pass null for unlimited) and immediately return {job_id, result_limit, scan_limit} with effective limits. Saves metadata/relations only; never downloads PDFs.",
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
          default: DEFAULT_CITATION_RESULT_LIMIT,
          description:
            "Run-wide result limit; defaults to 200 when omitted, or pass null for unlimited.",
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
    "Save a durable Web-compatible task without executing it. Estimate model usage with usage_estimate before running paid tasks. request is {kind: processing, request: ProcessingTaskRequest}, {kind: metadata, idempotency_key, request: MetadataTaskRequest (providers optional)}, or {kind: acquire-pdf|parse-documents, idempotency_key, selector, policy?} (for query selectors, omitting collection_scope targets collected papers only; pass collection_scope:'all' to include candidates; receipt echoes collection_scope). Scoped parsing selects only primary PDFs without the current deployment parse. Call control_task run explicitly after inspecting the saved scope.",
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
];

/** HTTP MCP only (no open Web pages exist over stdio). */
export const SHARED_VIEW_TOOLS: readonly Tool[] = [
  tool(
    "shared_view_query",
    "Read the shared view of open Web pages ({enabled, views, shows}). Call first for 'this paper'/'this paragraph'/current selection; use current=true. Returns IDs/anchors only (PDF pages are 1-based; proofread_page = shared_view_page - 1). Records last-read time in memory; makes no library writes.",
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

/** Single source of truth for HTTP MCP core tools (ADR 0078, revised 2026-12-21). */
export const HTTP_CORE_TOOL_NAMES: readonly string[] = [
  "status",
  "search_library",
  "library_counts",
  "read_literature",
  "document_read",
  "search_context",
  "read_references",
  "marks_query",
  "marks_manage",
  "notes_query",
  "shared_view_query",
  "shared_view_show",
  "folders_query",
  "folders_manage",
  "tags_query",
  "collect_literatures",
  "add_literatures",
  "acquire_pdf",
  "list_tasks",
  "inspect_task",
  "task_run",
] as const;

/** Single source of truth for HTTP MCP on-demand topics (ADR 0078, revised 2026-12-21). */
export const HTTP_ON_DEMAND_TOPICS: readonly HttpOnDemandTopic[] = [
  {
    topic: "reading",
    title: "阅读与全文",
    summary:
      "Inspect document segments, translations, figures, reference texts, evidence, artifacts, reading history, and archive state or builds.",
    tools: [
      "search_unified",
      "document_inspect",
      "document_annotation",
      "read_artifact_chunk",
      "read_reference",
      "reading_open",
      "reading_status",
      "archive_query",
      "archive_manage",
      "archive_references",
      "archive_arrangement",
      "read_article_identity",
    ],
  },
  {
    topic: "organize",
    title: "整理",
    summary:
      "Manage tags, saved filters, metadata edits, uncollecting, trash, bibliography export, faceted/exact counts, recognition, duplicates, attachments, and note writes.",
    tools: [
      "tags_manage",
      "filters_query",
      "filters_manage",
      "metadata_edit",
      "metadata_fields",
      "uncollect_literatures",
      "library_trash_query",
      "library_trash_manage",
      "library_facets",
      "library_exact_count",
      "export_bibliography",
      "recognize_literatures",
      "operation_history",
      "document_annotate",
      "archive_arrangement_edit",
      "duplicates_scan",
      "duplicates_query",
      "duplicates_merge",
      "attachments_query",
      "attachments_manage",
      "notes_manage",
    ],
  },
  {
    topic: "intake",
    title: "入库",
    summary:
      "Import bibliography, list/inspect/rename/withdraw/restore intake batches, discover metadata or citations, look up missing bibliography, preview PDF acquisition, and upload PDFs over MCP.",
    tools: [
      "import_bibliography",
      "intake_batches",
      "intake_batch_status",
      "intake_batch_report",
      "intake_batch_rename",
      WP.name,
      WW.name,
      WR.name,
      "discover_metadata",
      "discover_citations",
      "lookup_metadata",
      "acquire_pdf_preview",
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
      "Read task alias (read_task), create or control durable jobs, and estimate token/model usage.",
    tools: ["read_task", "control_task", "create_task", "usage_estimate"],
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
      "Read sanitized public library configuration, readiness status, source statistics, and agent sessions (config writes stay in Web/CLI).",
    tools: [
      "configuration_status",
      "configuration_read",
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

/** HTTP MCP discovery tools (ADR 0078, revised 2026-12-21); never listed or offered over stdio. */
export const HTTP_DISCOVERY_TOOLS: readonly Tool[] = [
  tool(
    "more_tools",
    "List on-demand tool topics, fetch a topic's definitions, or fetch one tool's full schema. Call {} to list the 9 topics, {topic} for one topic's definitions, or {tool} for a single tool's full schema and annotations. Call read-only on-demand tools via call_readonly_tool and write/network ones via call_write_tool (alias call_tool).",
    object({ topic: text, tool: text }, []),
    true,
  ),
  tool(
    "call_readonly_tool",
    "Call one read-only on-demand (non-core) MCP tool by name and arguments. Server enforces tool+operation read-only classification and rejects any write, network, or model operation. Fetch schemas via more_tools first; call core tools directly. Read-only.",
    object({ name: text, arguments: { type: "object" } }, ["name"]),
    true,
  ),
  tool(
    "call_write_tool",
    "Call one on-demand (non-core) MCP tool by name and arguments, including write, network, model, or maintenance operations (checked against server tool+operation access classification). Prefer call_readonly_tool for read-only tools. Core tools must be called directly.",
    object({ name: text, arguments: { type: "object" } }, ["name"]),
    DESTRUCTIVE_EXTERNAL,
  ),
  tool(
    "call_tool",
    "Alias of call_write_tool for calling on-demand (non-core) MCP tools by name and arguments (including write/network/model operations). Prefer call_readonly_tool for read-only tools. Core tools must be called directly.",
    object({ name: text, arguments: { type: "object" } }, ["name"]),
    DESTRUCTIVE_EXTERNAL,
  ),
];
export const HTTP_DISCOVERY_TOOL_SET: ReadonlySet<string> = new Set(
  HTTP_DISCOVERY_TOOLS.map((item) => item.name),
);

/** Fail fast at startup if the ADR 0078 catalog or access table drifts from declared tools. */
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
  assertMcpAccessTableComplete([
    ...declared,
    ...BROWSER_QUERY_TOOLS.map((item) => item.name),
    ...BROWSER_MAINTENANCE_TOOLS.map((item) => item.name),
  ]);
}
assertHttpCatalogIntegrity();
