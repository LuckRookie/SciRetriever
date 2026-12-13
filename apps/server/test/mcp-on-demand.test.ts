import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  DOCUMENT_INSPECT_OPERATIONS,
  DOCUMENT_READ_OPERATIONS,
  HTTP_CORE_TOOL_NAMES,
  HTTP_DISCOVERY_TOOLS,
  HTTP_ON_DEMAND_TOPICS,
  MAINTENANCE_TOOLS,
  QUERY_TOOLS,
  SHARED_VIEW_TOOLS,
} from "../src/mcp/tools.js";
import { SharedViewService } from "../src/workbench/shared-view.js";

const SPEC_CORE_TOOLS = [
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

const SPEC_TOPICS: Readonly<Record<string, readonly string[]>> = {
  reading: [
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
  organize: [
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
  intake: [
    "intake_batch_report",
    "intake_batch_rename",
    "intake_batch_withdrawal_preview",
    "intake_batch_withdraw",
    "intake_batch_restore",
    "lookup_metadata",
    "begin_pdf_upload",
    "append_pdf_upload",
    "supplement_pdf_upload",
    "discard_pdf_upload",
    "commit_pdf_upload",
  ],
  tasks: [
    "read_task",
    "task_run",
    "control_task",
    "create_task",
    "usage_estimate",
  ],
  processing: [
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
  extraction: [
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
  proofread: [
    "proofread_build",
    "proofread_inspect",
    "proofread_page",
    "proofread_save",
    "proofread_text",
    "document_publish_proofread",
  ],
  configuration: [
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
  maintenance: [
    "rebuild_index",
    "rebuild_library_search",
    "rebuild_processor_index",
    "refresh_index",
    "verify_catalog",
    "verify_index",
    "index_status",
  ],
};

describe("ADR 0078: HTTP MCP core tools, on-demand discovery, and document_read/document_inspect split", () => {
  it("matches the ADR 0078 core/category roster without duplicates or gaps and enforces description/size budgets", () => {
    expect(HTTP_CORE_TOOL_NAMES).toEqual(SPEC_CORE_TOOLS);
    expect(HTTP_ON_DEMAND_TOPICS.map((t) => t.topic)).toEqual(
      Object.keys(SPEC_TOPICS),
    );
    for (const entry of HTTP_ON_DEMAND_TOPICS) {
      expect(entry.tools, entry.topic).toEqual(SPEC_TOPICS[entry.topic]);
      expect(entry.summary.trim().length, entry.topic).toBeGreaterThan(10);
    }

    const declared = new Map(
      [...QUERY_TOOLS, ...MAINTENANCE_TOOLS, ...SHARED_VIEW_TOOLS].map((t) => [
        t.name,
        t,
      ]),
    );
    const catalogNames = [
      ...HTTP_CORE_TOOL_NAMES,
      ...HTTP_ON_DEMAND_TOPICS.flatMap((t) => t.tools),
    ];
    expect(new Set(catalogNames).size).toBe(catalogNames.length);
    expect(catalogNames.length).toBe(124);
    expect(new Set(catalogNames)).toEqual(new Set(declared.keys()));

    // Discovery tool annotations match spec.
    const more = HTTP_DISCOVERY_TOOLS.find((t) => t.name === "more_tools")!;
    expect(more.annotations?.readOnlyHint).toBe(true);
    expect("destructiveHint" in (more.annotations ?? {})).toBe(false);
    expect(more.annotations?.openWorldHint).toBe(false);

    const invoke = HTTP_DISCOVERY_TOOLS.find((t) => t.name === "call_tool")!;
    expect(invoke.annotations?.readOnlyHint).toBe(false);
    expect(invoke.annotations?.destructiveHint).toBe(true);
    expect(invoke.annotations?.openWorldHint).toBe(true);

    // Every listed HTTP tool description <= 400 chars and full tools/list JSON <= 28,000 chars.
    const listed = [
      ...HTTP_CORE_TOOL_NAMES.map((name) => declared.get(name)!),
      ...HTTP_DISCOVERY_TOOLS,
    ];
    expect(listed).toHaveLength(29);
    for (const item of listed) {
      expect(
        (item.description ?? "").length,
        `${item.name} description length ${(item.description ?? "").length}`,
      ).toBeLessThanOrEqual(400);
    }
    const serialized = JSON.stringify({ tools: listed });
    expect(serialized.length).toBeLessThanOrEqual(28_000);
  });

  it("serves core + discovery over HTTP, full list over stdio, validates more_tools/call_tool/document split, and records the invoked tool in operation_records", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-ondemand-"));
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    const query = await createQueryApplication(home);
    const sharedView = await SharedViewService.create();
    const httpHost = createMcpServer({
      home,
      maintenance: true,
      httpAccess: { actor: "mcp:web-key" },
      sharedView,
      sharedApplications: true,
      applicationFactory: async () => app,
      queryFactory: async () => query,
    });
    const stdioHost = createMcpServer({
      home,
      maintenance: true,
      sharedApplications: true,
      applicationFactory: async () => app,
      queryFactory: async () => query,
    });
    const httpClient = new Client({ name: "http-ondemand", version: "1" });
    const stdioClient = new Client({ name: "stdio-full", version: "1" });
    const [hClientTr, hServerTr] = InMemoryTransport.createLinkedPair();
    const [sClientTr, sServerTr] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([
        httpHost.connect(hServerTr),
        httpClient.connect(hClientTr),
        stdioHost.connect(sServerTr),
        stdioClient.connect(sClientTr),
      ]);

      // HTTP tools/list: exactly 29 tools and <= 28,000 chars serialized.
      const httpList = await httpClient.listTools();
      expect(httpList.tools).toHaveLength(29);
      expect(httpList.tools.map((t) => t.name)).toEqual([
        ...SPEC_CORE_TOOLS,
        "more_tools",
        "call_tool",
      ]);
      expect(JSON.stringify(httpList).length).toBeLessThanOrEqual(28_000);
      for (const t of httpList.tools) {
        expect((t.description ?? "").length, t.name).toBeLessThanOrEqual(400);
      }

      // stdio tools/list: all query + maintenance tools, NO more_tools or call_tool, both document_read & document_inspect present.
      const stdioList = await stdioClient.listTools();
      const stdioNames = stdioList.tools.map((t) => t.name);
      expect(stdioNames).toEqual(
        [...QUERY_TOOLS, ...MAINTENANCE_TOOLS].map((t) => t.name),
      );
      expect(stdioNames).not.toContain("more_tools");
      expect(stdioNames).not.toContain("call_tool");
      expect(stdioNames).toContain("document_read");
      expect(stdioNames).toContain("document_inspect");

      // more_tools without topic -> 9 topics in spec order.
      const topicsReply = await httpClient.callTool({
        name: "more_tools",
        arguments: {},
      });
      expect(topicsReply.isError).not.toBe(true);
      const topicsData = (
        topicsReply.structuredContent as {
          result: {
            topics: {
              topic: string;
              title: string;
              summary: string;
              tools: string[];
            }[];
          };
        }
      ).result.topics;
      expect(topicsData.map((t) => t.topic)).toEqual(Object.keys(SPEC_TOPICS));
      for (const t of topicsData) {
        expect(t.tools).toEqual(SPEC_TOPICS[t.topic]);
      }

      // more_tools with a valid topic -> exact tool definitions matching stdio.
      const readingReply = await httpClient.callTool({
        name: "more_tools",
        arguments: { topic: "reading" },
      });
      expect(readingReply.isError).not.toBe(true);
      const readingTools = (
        readingReply.structuredContent as {
          result: { topic: string; tools: { name: string }[] };
        }
      ).result;
      expect(readingTools.topic).toBe("reading");
      expect(readingTools.tools.map((t) => t.name)).toEqual(
        SPEC_TOPICS.reading,
      );
      const stdioByName = new Map(stdioList.tools.map((t) => [t.name, t]));
      for (const def of readingTools.tools) {
        expect(def).toEqual(stdioByName.get(def.name));
      }

      // more_tools with an unknown topic -> mcp-input-invalid + data.hint listing all topics.
      const badTopic = await httpClient.callTool({
        name: "more_tools",
        arguments: { topic: "nonexistent" },
      });
      expect(badTopic.isError).toBe(true);
      const badTopicFailure = (
        badTopic.structuredContent as {
          result: { failure: { code: string; data?: { hint?: string } } };
        }
      ).result.failure;
      expect(badTopicFailure.code).toBe("mcp-input-invalid");
      for (const topic of Object.keys(SPEC_TOPICS))
        expect(badTopicFailure.data?.hint).toContain(topic);

      // call_tool: read-only tool matches direct stdio call.
      const directCounts = await stdioClient.callTool({
        name: "library_counts",
        arguments: { query: {} },
      });
      const viaCallTool = await httpClient.callTool({
        name: "call_tool",
        arguments: { name: "library_counts", arguments: { query: {} } },
      });
      expect(viaCallTool.isError).not.toBe(true);
      expect(viaCallTool.structuredContent).toEqual(
        directCounts.structuredContent,
      );

      // call_tool: write tool (filters_manage) executes and records its real operation (not call_tool) in operation_records.
      const filterCreate = await httpClient.callTool({
        name: "call_tool",
        arguments: {
          name: "filters_manage",
          arguments: {
            operation: "create",
            request: { name: "On-demand filter", query: {}, sort: "title-asc" },
          },
        },
      });
      expect(filterCreate.isError).not.toBe(true);
      const db = new DatabaseSync(join(home, "catalog.sqlite"), {
        readOnly: true,
      });
      let ops: { operation: string; actor: string }[];
      try {
        ops = db
          .prepare("SELECT operation, actor FROM operation_records")
          .all() as { operation: string; actor: string }[];
      } finally {
        db.close();
      }
      expect(ops.length).toBeGreaterThan(0);
      expect(ops.some((row) => row.operation.includes("filter"))).toBe(true);
      expect(ops.every((row) => row.operation !== "call_tool")).toBe(true);
      expect(ops.every((row) => row.actor === "mcp:web-key")).toBe(true);

      // call_tool: core tool, discovery tool, and unknown tool -> mcp-input-invalid + data.hint.
      for (const [badName, expectedHintSub] of [
        ["status", "core tool"],
        ["more_tools", "discovery tool"],
        ["call_tool", "discovery tool"],
        ["totally_nonexistent_tool", "more_tools"],
      ] as const) {
        const rejected = await httpClient.callTool({
          name: "call_tool",
          arguments: { name: badName, arguments: {} },
        });
        expect(rejected.isError, badName).toBe(true);
        expect(rejected.structuredContent, badName).toMatchObject({
          result: {
            failure: {
              code: "mcp-input-invalid",
              data: { hint: expect.stringContaining(expectedHintSub) },
            },
          },
        });
      }

      // call_tool: invalid arguments return the exact same error as calling the target directly.
      const invalidArgs = { operation: "list", request: { extra: 1 } };
      const directBad = await stdioClient.callTool({
        name: "filters_query",
        arguments: invalidArgs,
      });
      const viaCallToolBad = await httpClient.callTool({
        name: "call_tool",
        arguments: { name: "filters_query", arguments: invalidArgs },
      });
      expect(viaCallToolBad.isError).toBe(true);
      expect(viaCallToolBad.structuredContent).toEqual(
        directBad.structuredContent,
      );

      // document_read / document_inspect operation mismatch -> mcp-input-invalid + data.hint on both HTTP and stdio.
      for (const op of [DOCUMENT_INSPECT_OPERATIONS[0], "default"] as const) {
        for (const c of [httpClient, stdioClient]) {
          const wrong = await c.callTool({
            name: "document_read",
            arguments: {
              operation: op,
              request: { document_version_id: randomUUID() },
            },
          });
          expect(wrong.isError).toBe(true);
          expect(wrong.structuredContent).toMatchObject({
            result: {
              failure: {
                code: "mcp-input-invalid",
                data: { hint: expect.stringContaining("document_inspect") },
              },
            },
          });
        }
      }
      for (const op of [DOCUMENT_READ_OPERATIONS[0], "outline"] as const) {
        const wrongStdio = await stdioClient.callTool({
          name: "document_inspect",
          arguments: {
            operation: op,
            request: { document_version_id: randomUUID() },
          },
        });
        expect(wrongStdio.isError).toBe(true);
        expect(wrongStdio.structuredContent).toMatchObject({
          result: {
            failure: {
              code: "mcp-input-invalid",
              data: { hint: expect.stringContaining("document_read") },
            },
          },
        });

        const wrongHttpViaCallTool = await httpClient.callTool({
          name: "call_tool",
          arguments: {
            name: "document_inspect",
            arguments: {
              operation: op,
              request: { document_version_id: randomUUID() },
            },
          },
        });
        expect(wrongHttpViaCallTool.isError).toBe(true);
        expect(wrongHttpViaCallTool.structuredContent).toMatchObject({
          result: {
            failure: {
              code: "mcp-input-invalid",
              data: { hint: expect.stringContaining("document_read") },
            },
          },
        });
      }
    } finally {
      await httpClient.close();
      await stdioClient.close();
      await httpHost.close();
      await stdioHost.close();
      await query.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);
});
