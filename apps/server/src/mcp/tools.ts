import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  METADATA_FIELDS,
  DRAFT_FACT_SORTS,
  TRANSLATION_LANGUAGES,
} from "@sciretriever/contracts";
import { CONFIGURATION_SECTIONS } from "../configuration/owner.js";

const text = { type: "string" };
const id = {
  type: "string",
  pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$",
};
const hash = { type: "string", pattern: "^[0-9a-f]{64}$" };
const sessionId = { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" };
const epoch = { type: "integer", minimum: 0 };
const positive = { type: "integer", minimum: 1 };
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
const WRITE_LOCAL: ToolMode = {
  readOnly: false,
  destructive: false,
  openWorld: false,
};
const WRITE_LOCAL_IDEMPOTENT: ToolMode = {
  readOnly: false,
  destructive: false,
  idempotent: true,
  openWorld: false,
};
const WRITE_EXTERNAL: ToolMode = {
  readOnly: false,
  destructive: false,
  openWorld: true,
};
const DESTRUCTIVE_LOCAL: ToolMode = {
  readOnly: false,
  destructive: true,
  openWorld: false,
};
const DESTRUCTIVE_EXTERNAL: ToolMode = {
  readOnly: false,
  destructive: true,
  openWorld: true,
};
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
  return {
    name,
    description,
    inputSchema,
    annotations,
  };
}
export const BROWSER_QUERY_TOOLS: readonly Tool[] = [
  tool(
    "runtime_list_tasks",
    "Read tasks with progress {total,done} from the explicitly connected Web runtime. done counts targets with completed, failed or skipped dispositions. Does not open another Application.",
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
    "Read task detail from the explicitly connected Web runtime.",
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
    "Preview missing or explicitly older-method drafts from existing current raw parses. Returns mutually exclusive paper counts plus process_parts. Read-only: no PDF inspection, draft formation, parser, model or network. Remote Agents use HTTP MCP /mcp; no direct Bearer query route.",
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
    "Read persistent intake batches. request is {operation:list,request:{limit?,cursor?,states?,needs_decision?}} or {operation:get,request:{batch_id}}. When both states and needs_decision=true are provided, returns their union.",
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
    "Read the library tag vocabulary (list/search/show/state/changes/undo-preview), ordered literature assignment, assignment-detail (reasons, evidence segment locators with a stale flag, origin and locks; empty items without an assignment), or a model-free backfill-preview. List/search returns {items,total,next_offset}; each item has the Tag fields plus uses, the direct literature assignment count (same as show.uses, excluding descendants). List defaults to active tags. Parent and merged tags resolve to active children. Preview reports candidates and estimated calls; old assignments may need explicit backfill.",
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
    "Read an original PDF page or region as bounded PNG base64 without model calls or catalog writes. Pages are zero-based.",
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
    "Explicitly read a bounded chunk of catalog-owned PDF or Markdown bytes. Start with offset 0 and expected_sha256 null; bind every following chunk to the returned sha256. No server file paths. Document resources use document_read/resource.",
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
    "Read folder tree and distinct direct/descendant counts, preview deletion, or export sciretriever-folders version 1. list request {}; delete-preview request {folder_id}; export request {cursor:null for first page, limit:1..1000}. Export's first page includes the complete tree; members carry folder_id, literature_id, existing DOI/arXiv/PMID/PMCID identifiers, title and year. Follow next_cursor until null; members are ordered by (folder_id,literature_id), later pages may see committed changes. Does not write.",
    object({
      operation: { enum: ["list", "delete-preview", "export"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "library_trash_query",
    "Read recently deleted papers. list request {limit:1..100, cursor:null for first page} returns items {literature:{literature_id,identifiers,title,year},deleted_at,deleted_by}, newest deletion first, ties by literature_id; follow next_cursor until null. count request {} returns {total_count}. Deleted papers are hidden from every other read. Does not write.",
    object({
      operation: { enum: ["list", "count"] },
      request: { type: "object" },
    }),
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
    "Search existing literature with full LibraryQuery filters, sorting and pagination. Listing defaults to collected papers, except recently_opened, which also lists opened candidates. Use query.collection_scope='all' to list the entire library, or 'candidates' for papers not in the library (intake order by default; collected-desc is invalid there). Text search, and any search by title, author, venue, publisher, identifiers, ORCID, discovery run or intake batch, defaults to the entire library (collected papers and candidates); pass query.collection_scope='collected' to keep it to collected papers. A miss never starts discovery or PDF acquisition. The legacy text/limit/cursor form remains supported. relevance_scored_count means only that many workset matches were scored. Other matches follow in workset order. scan_incomplete means earlier entries remain to scan even when the current window is empty. scan_side identifies whether these entries are raw hits or workset members. Member windows also support workset time order. Pass next_window_cursor as window_cursor with the same search terms and, for member windows, the same workset. Use cursor for another page in the current window.",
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
                "LibraryQuery: text, title, author, author_orcids, identifiers, publication_year_from/to, venue, publisher, publication_forms, article_kinds, languages, keywords, version_roles, statuses, missing_steps, needs_manual_pdf, has_primary_pdf (per version; true/false, null or omitted means no filter), needs_metadata, discovery_run_ids, text_levels, has_draft_differences, has_image_only_pages, cited_by_results, has_unfound_citations. Draft fact filters and sort keys use the primary PDF default only; non-drafts match neither true nor false. Returned draft_facts are catalog facts, not a proofreading action.",
            },
            limit: { type: "integer", minimum: 1, maximum: 100 },
            cursor: nullable(text),
            window_cursor: text,
            sort: {
              enum: [
                "relevance",
                "intake-desc",
                "collected-desc",
                "opened-desc",
                "publication-year-desc",
                "publication-year-asc",
                "title-asc",
                "title-desc",
                ...DRAFT_FACT_SORTS,
              ],
            },
          },
          ["query"],
        ),
      ],
    },
  ),
  tool(
    "read_literature",
    "Read existing metadata, assets, parse information and current article identity assessment. draft_facts describes the primary PDF default; each PDF asset's default_text includes its fixed document_version_id, text_level and nullable draft_facts. These catalog facts do not start proofreading. IDs and hashes are stable references.",
    object({ literature_id: id }),
  ),
  tool(
    "document_read",
    "Read existing fixed document versions with text_level=draft|proofread, determined by the version, not the current default. Describe adds draft_summary={differs_segments,differences,image_only_pages} only for drafts. Draft segment/slice/evidence locations carry basis=text-layer-match|text-layer-differs|no-text-layer; corrected versions keep their existing basis. Draft outline roles are null; requesting roles on draft segments returns the whole draft with coverage_note. Read figures/reference-texts with {document_version_id,annotation_id,max_bytes,continuation} as bounded JSON. Read parts with {literature_id,offset,limit}; corrections with {document_version_id,segment_id,max_bytes,continuation} is corrected-only. draft-differences uses that request on a draft and returns its saved differences as json-utf8; collect every continuation before parsing JSON. Describe optionally returns layout ranges in UTF-8 bytes. Outline titles are null without a heading. Corrected outline/segments accept annotation_id to pin roles, and segments accepts roles to filter corrected blocks. Read raw parsing status with parsing-status and {literature_id,asset_id}. Stored machine translation: describe adds translation={target_language,state,units,translated}, state none|stale|complete|partial|same-language, and translation_languages (languages this content has a translation in, sorted); describe, translation, slice and layers accept optional target_language (default: the library language), and layers in another language than its translation part returns translation-unavailable; translation with {document_version_id,section_id,limit,cursor} returns units {unit_id,segment_ids,translation|null}; slice accepts text=original|translation|bilingual and then returns machine_translation, target_language and untranslated_units; ranges stay original UTF-8 positions, translated text carries no evidence and none/stale returns translation-unavailable. Stored reading layers (machine-written points and digest, never evidence; their evidence is the original): describe adds layers={state,points,target_language,reason}, state none|stale|complete|not-applicable, reason long-document|too-short; layers with {document_version_id,part:overview|outline,text?,format?:json|markdown,limit?,cursor?} returns the overview (keywords {source: author|null, items}: the authors' only, summary, the 3-5 primary points each with basis, data rows {quantity,value,source}, limits the authors state, advice (no longer written: empty on new layers), and all points by section, no evidence) in one page, or outline points (limit<=50); every point has primary, label, kind (context|question|method|result|analysis|claim|limit) and relations {word: see|follows|based_on|explains|sums_up|extends, targets}; outline points have evidence {kind:sentence,unit_id,segment_ids,start_utf8,end_utf8,paragraph,sentences,text}|{kind:block,segment_id,block_kind,caption,paragraph} and resolvable evidence references; text=translation|bilingual needs the translation part (else translation-unavailable); format=markdown exports the same as Markdown; no layers returns layers-unavailable with state and reason. Read overview first, then outline, then slices. request follows the operation's closed document-read contract. Bounded and read-only; never parses, forms a draft or downloads. Remote Agents use this tool over HTTP MCP /mcp, not query HTTP routes.",
    object({
      operation: {
        enum: [
          "figures",
          "reference-texts",
          "parts",
          "corrections",
          "draft-differences",
          "translation",
          "layers",
          "parsing-status",
          "default",
          "describe",
          "outline",
          "segments",
          "slice",
          "resources",
          "resource",
          "evidence",
          "material",
        ],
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
    "Retrieve existing source or mixed knowledge context. Source-text hits carry text_level=draft|proofread from their verified fixed version. request is the MaterialContextRequest or KnowledgeContextRequest contract, including scope/version/budget/continuation. Both kinds can return index-stale coverage with verified items and continuation. Mixed context keeps per-literature index-stale gaps and a material-index-stale summary, and still returns verified processor results. Material receipts include current source_revision and active indexed_revision. An index mutation invalidates old cursors, including mixed pages of processor results, and requires a new query. This read-only tool never refreshes/rebuilds an index or generates content.",
    object({
      kind: { enum: ["material", "knowledge"] },
      request: { type: "object" },
    }),
  ),
  tool(
    "read_task",
    "Read durable task state, fixed targets, result references, failures and bounded per-article acquisition_traces. accepted/queued/running is not a completed scientific result.",
    object({ job_id: text }),
  ),
  tool(
    "read_article_identity",
    "Read a saved, evidence-linked article assessment and whether it is current. match-supported is an advisory identity judgment, not a scientific correctness guarantee.",
    object({ assessment_id: id }),
  ),
  tool(
    "read_references",
    "Read a page of linked references/citations already stored in the library with source support; no external discovery. request is {literature_id, direction: 'references' | 'cited-by', limit?: integer >= 1 (default 50), cursor?: string | null (default null)}. To read all parsed reference entries extracted from a paper's full text (including entries not yet in the library), use document_read with operation='reference-texts'.",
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
    "list_tasks",
    "List persisted tasks with progress {total,done}, cursor and active/attention/ended filter. done counts targets with completed, failed or skipped dispositions. Read-only; does not recover or execute tasks.",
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
    "Read task targets, results, failures, events, acquisition_traces, interventions, policy and budget. acquisition_traces_truncated flags the bounded source history. Read-only, including tasks created from Web/CLI.",
    object({ job_id: text }),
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
    "Freeze and start a durable draft backfill task from existing raw parses. selector is the same query/literatures scope as PDF acquisition; include_older_method defaults false. Does not parse, archive, call models or use network. Returns a saved job with goal draft and scope; read_task gives progress and per-part results, control_task can cancel. Committed drafts survive cancellation.",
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
    "Explicit reading-mark create, update, delete, restore or place. create request {literature_id, kind: highlight|region, color: yellow|blue|green|red|purple, note?, quote?, quote_prefix?, quote_suffix?, pdf?: {sha256, page, rects: [[x,y,w,h]], continued?: {page, rects}}, document?: {document_version_id, start_utf8, end_utf8}}; a highlight needs its quote (continued must have page = page + 1), a region needs single-page pdf (no continued). update {mark_id, color?, note?, pdf?, document?}; delete and restore {mark_id}. place {mark_id,target:{pdf:{sha256,page,rects,continued?}}|{document:{document_version_id,start_utf8,end_utf8}},similarity:0.7..1,method:mark-locate-v1} saves a location on the same part without changing original anchors. list/JSON export include places from the current method. Deleted marks stay restorable for 30 days. See MarkOperation contract.",
    object({
      operation: { enum: ["create", "update", "delete", "restore", "place"] },
      request: { type: "object" },
    }),
    DESTRUCTIVE_LOCAL,
  ),
  tool(
    "library_trash_manage",
    "Move papers to recently deleted or restore them. selector {kind:'literatures', literature_ids: 1..1000 distinct IDs}. delete hides each paper from all reads but keeps its bibliography, files, full text, folder membership, reading history and marks; restore makes them visible again. Missing, withdrawn or already deleted papers (for restore: papers not in recently deleted) are not changes. A paper targeted by a queued or running task refuses the whole request with library-trash-busy. Reports {operation,target_count,changed}. There is no permanent deletion.",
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
    "reading_open",
    "Explicitly record opening a paper for shared recent reading history. Queries themselves never update history.",
    object({ literature_id: id }),
    WRITE_LOCAL,
  ),
  tool(
    "collect_literatures",
    "Collect selected literature versions. Pass literature IDs or a library query selecting all matches. Reports target_count and newly_collected.",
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
    "Remove selected literature versions from the library; they become candidates again and leave every folder. Bibliography, sources, files, full text, annotations, tags, reading history and batches stay. Same selector as collect_literatures. Reports target_count, removed and folder_members_removed.",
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
    "Freeze READY literature IDs with their corrected part versions and descriptions. Supply {kind:'literatures',literature_ids} or {kind:'query',query:LibraryQuery}. Reports non-ready exclusions, never builds or analyzes them.",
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
    "Explicit build {schema_version:2,selector:{kind:'literatures',literature_ids} or {kind:'query',query},mode:'full'|'legacy-vlm-markdown',from_step:null|step,idempotency_key}; resume {literature_id}; resolve {issue_ids,resolution:'continue'|'skip'|'cancel'}. In mode full, a part without a raw parse for the deployment profile is parsed first through the configured parser service (MinerU) and an existing parse is reused; legacy-vlm-markdown requires pre-existing raw parses and never parses. Parsing the full text runs arrange, proofread, render, layers (digest and outline of points), metadata, references, tags, translate (the full text, then the layers' translation) and align (chunk-level alignment between original and translation) on the primary PDF; layers, translate and align failures are issues that never block readiness or the later steps. Correct failed facts using arrangement/text editing, metadata or tag commands before resume; acknowledgement cannot establish readiness.",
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
    "Explicitly publish a complete immutable proofreading version as the default readable document. Read document_read/default first and supply its current revision as expected_default_revision, including when the current default is a draft; null means no default. On publication-conflict, read default again, check the current proofreading input and retry with the returned revision. An accepted fixed version is retained even if the default CAS fails. No parser or model call.",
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
    "Consume a complete hash-verified upload and attach it as the existing literature's primary PDF through intake supplement. Returns {batch_id, file}: status is uploaded when missing, existing when the primary PDF has the same sha256, or conflict (intake-file-conflict) when different without overwriting. Moves a candidate literature into the library. Available on HTTP MCP and on stdio MCP --maintenance.",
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
    "Submit USER-REQUESTED PDF acquisition for explicit literature IDs using configured public/API/Browser routes. Returns a durable job reference, not a PDF-success claim.",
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
    "Perform USER-REQUESTED bounded topic discovery; saves metadata only. Does not download PDF. The result is an operation report, not a relevance guarantee.",
    object({
      query: text,
      year_from: nullable(positive),
      year_to: nullable(positive),
      providers: {
        type: "array",
        minItems: 1,
        maxItems: 32,
        items: object({
          provider_name: text,
          scan_limit: { type: "integer", minimum: 1 },
        }),
      },
    }),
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
    'Explicitly import supplied bibliography bytes as text into the shared library; no PDF acquisition. Formats: bibtex, biblatex, ris, csl-json, endnote-tagged (EndNote .enw, CNKI/Wanfang/VIP "EndNote" .txt), endnote-xml (EndNote .xml) and noteexpress (.net, CNKI "NoteExpress" .txt). Omit format to have it recognized from file_name (.bib, .ris, .json, .enw, .net), else from the content\'s first line (%0, {Reference Type}:, TY  -, or an EndNote <xml><records> root); an unrecognized file is intake-format-unsupported. Attachment paths in the file are only file names for pairing; the files are never read.',
    object(
      {
        format: {
          enum: [
            "bibtex",
            "biblatex",
            "ris",
            "csl-json",
            "endnote-tagged",
            "endnote-xml",
            "noteexpress",
          ],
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
    "Explicitly add papers the user names, one DOI, DOI or publisher address, arXiv ID, PMID or title per line (at most 200 non-empty lines; more is intake-lookup-too-many), or add one paper from a parsed reference with from_reference ({literature_id, reference_id, doi?}, where reference_id comes from document_read operation='reference-texts'). Pass exactly one of text, lines, or from_reference. With text or lines, an identifier already in this library is matched there without any source query; other lines are recognized with the configured metadata sources (no model, no PDF download) and recognized papers are added synchronously, while lines matching several works or none are listed in not_added with reason and candidates. With from_reference, the parsed reference DOI is used when present (ignoring optional doi); otherwise optional doi (must be a valid DOI) is used, and when neither exists it fails with reference-without-doi (missing literature or reference is reference-not-found); a paper already in the library returns outcome=in-library, a candidate is collected with outcome=collected (both without creating a batch), and an absent paper is added synchronously in a single-item lookup batch with outcome=added (falling back to the reference's parsed metadata marked needs_metadata when no source answers), returning {outcome, literature_id, batch_id, title}.",
    object(
      {
        text: { type: "string", minLength: 1, maxLength: 786432 },
        lines: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          items: { type: "string", maxLength: 8192 },
        },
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
    "Explicitly re-read the saved primary PDF of literatures marked needs-metadata and recognize them with the intake rules and configured sources; no model, no PDF download. Pass literature IDs or {kind:'needs-metadata'} for every marked paper with a PDF (at most 10,000). Returns the durable task; refused with pdf-reader-missing when this server cannot read PDFs.",
    object({
      selector: {
        oneOf: [
          object({
            kind: { const: "literatures" },
            literature_ids: {
              type: "array",
              minItems: 1,
              maxItems: 1000,
              uniqueItems: true,
              items: id,
            },
          }),
          object({ kind: { const: "needs-metadata" } }),
        ],
      },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "lookup_metadata",
    "Explicitly complete bibliography for existing literatures through configured metadata sources; records a durable task, never downloads PDF.",
    object({
      literature_ids: {
        type: "array",
        items: id,
        minItems: 1,
        maxItems: 1000,
        uniqueItems: true,
      },
      scan_limit: { type: "integer", minimum: 1 },
    }),
    WRITE_EXTERNAL,
  ),
  tool(
    "discover_citations",
    "Explicitly expand existing literature references or citations using configured sources. Saves metadata/relations, not PDFs.",
    object(
      {
        seed_literature_id: id,
        direction: { enum: ["references", "cited-by"] },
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
      ["seed_literature_id", "direction"],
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
  tool(
    "create_task",
    "Save a durable Web-compatible task without executing it. request is {kind: processing, request: ProcessingTaskRequest}, {kind: metadata, idempotency_key, request: MetadataTaskRequest (providers optional)}, or {kind: acquire-pdf|parse-documents, idempotency_key, selector, policy?}. Scoped parsing selects only primary PDFs without the current deployment parse. Call control_task run explicitly after inspecting the saved scope.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "resolve_intervention",
    "Resolve a saved task intervention belonging to the named job. Does not implicitly run the task; use control_task afterward if required.",
    object({
      job_id: text,
      intervention_id: text,
      resolution: { enum: ["continue", "skip", "cancel"] },
    }),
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
    "create_extraction",
    "Create a delivery operation from a previously prepared caller spec and fixed manifest. Does not perform automatic extraction.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "read_extraction",
    "Read a saved extraction delivery operation.",
    object({ operation_id: text }),
  ),
  tool(
    "submit_extraction",
    "Validate and deliver caller-produced evidence-linked candidates. request follows ExtractionSubmission; retain idempotency keys on retry.",
    object({ request: { type: "object" } }),
    WRITE_LOCAL,
  ),
  tool(
    "read_extraction_receipt",
    "Read a persisted delivery receipt; acceptance is protocol validation, not downstream scientific approval.",
    object({ receipt_id: text }),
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
    "Read the shared view of open Web workbench pages ({enabled, views, shows}) in memory. Call this first whenever the user refers to 'this paper', 'this paragraph', 'here', 'my selection', or what they are currently looking at; rely on the view with current=true. Views carry identifiers and anchors only (never full text); use read_literature, document_read, or marks_query to read content. Read-only; records last_read_at and last_read_by (mcp:web-key).",
    object({}),
    true,
  ),
  tool(
    "shared_view_show",
    "Send a target object and short plain-text note (1-200 chars) to open Web workbench pages as a waiting 'show to person' item (opens only when the user clicks it; returns {show_id, open_pages}). Use this whenever you want the user to look at a paper/mark/anchor, folder/batch/filter/query scope, or workbench relative address (/?...), instead of pasting raw URLs in chat. target is {kind:'literature',literature_id,location?:{mark_id}|{pdf}|{document}}, {kind:'scope',folder_id|batch_id|filter_id|query}, or {kind:'address',address}.",
    object({
      target: { type: "object" },
      note: { type: "string", minLength: 1, maxLength: 200 },
    }),
    WRITE_LOCAL,
  ),
];
