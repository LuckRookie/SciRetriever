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
  ACQUIRE_PDF_PREVIEW_TOOL_SCHEMA,
  ARCHIVE_MANAGE_TOOL_SCHEMA,
  COLLECT_LITERATURES_TOOL_SCHEMA,
  DOCUMENT_READ_TOOL_SCHEMA,
  FOLDERS_MANAGE_TOOL_SCHEMA,
  FOLDERS_QUERY_TOOL_SCHEMA,
  LIBRARY_COUNTS_TOOL_SCHEMA,
  LIBRARY_QUERY_STUBS,
  MARKS_MANAGE_TOOL_SCHEMA,
  MARKS_QUERY_TOOL_SCHEMA,
  NOTES_QUERY_TOOL_SCHEMA,
  SEARCH_CONTEXT_TOOL_SCHEMA,
  SEARCH_LIBRARY_TOOL_SCHEMA,
  SHARED_VIEW_SHOW_TOOL_SCHEMA,
  TAGS_QUERY_TOOL_SCHEMA,
  toJsonSchema,
  type Schema,
} from "@sciretriever/contracts";
import {
  DOCUMENT_INSPECT_OPERATIONS,
  DOCUMENT_READ_OPERATIONS,
  HTTP_CORE_TOOL_NAMES,
  HTTP_DISCOVERY_TOOLS,
  HTTP_ON_DEMAND_TOPICS,
  MAINTENANCE_TOOLS,
  QUERY_TOOLS,
  SHARED_VIEW_TOOLS,
  TOOL_STRICT_SCHEMAS,
} from "../src/mcp/tools.js";
import { WRITING_TOOLS } from "../src/mcp/agent-tools.js";
import { SharedViewService } from "../src/workbench/shared-view.js";
import { classifyMcpToolCall } from "../src/mcp/access-classification.js";
import { TypeScriptConfigurationOwner } from "../src/configuration/owner.js";
import { LayeredConfigurationOwner } from "../src/configuration/account-layer.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";

const SPEC_CORE_TOOLS = [
  "status",
  "find",
  "read",
  "check_quote",
  "look",
  "show",
  "annotate",
  "folders",
  "organize",
  "export",
  "tags_query",
  "add",
  "get",
  "discover",
  "process",
  "jobs",
  "manuscript",
  "suggest",
] as const;

const MOVED_TO_ON_DEMAND = [
  "add_literatures",
  "list_tasks",
  "inspect_task",
  "task_run",
  "search_library",
  "search_context",
  "library_counts",
  "read_literature",
  "document_read",
  "read_references",
  "import_bibliography",
  "export_bibliography",
  "intake_batches",
  "intake_batch_status",
  "library_trash_manage",
  "archive_manage",
  "uncollect_literatures",
  "acquire_pdf",
  "acquire_pdf_preview",
  "discover_metadata",
  "discover_citations",
  "folders_query",
  "folders_manage",
  "collect_literatures",
  "shared_view_query",
  "shared_view_show",
  "marks_query",
  "marks_manage",
  "notes_query",
] as const;

const SPEC_TOPICS: Readonly<Record<string, readonly string[]>> = {
  reading: [
    "search_library",
    "search_context",
    "library_counts",
    "search_unified",
    "read_literature",
    "document_read",
    "document_inspect",
    "document_annotation",
    "read_artifact_chunk",
    "read_references",
    "read_reference",
    "reading_open",
    "reading_status",
    "archive_query",
    "archive_manage",
    "archive_references",
    "archive_arrangement",
    "read_article_identity",
    "shared_view_query",
    "shared_view_show",
  ],
  organize: [
    "folders_query",
    "folders_manage",
    "collect_literatures",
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
    "marks_query",
    "marks_manage",
    "notes_query",
    "notes_manage",
  ],
  intake: [
    "add_literatures",
    "import_bibliography",
    "intake_batches",
    "intake_batch_status",
    "intake_batch_report",
    "intake_batch_rename",
    "intake_batch_withdrawal_preview",
    "intake_batch_withdraw",
    "intake_batch_restore",
    "discover_metadata",
    "discover_citations",
    "lookup_metadata",
    "acquire_pdf",
    "acquire_pdf_preview",
    "begin_pdf_upload",
    "append_pdf_upload",
    "supplement_pdf_upload",
    "discard_pdf_upload",
    "commit_pdf_upload",
  ],
  tasks: [
    "list_tasks",
    "inspect_task",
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
    "verify_projections",
    "index_status",
  ],
};

const REMOVED_CONFIG_TOOLS = [
  "configuration_preview",
  "configuration_publish",
  "configuration_credential",
  "configuration_probe",
  "configuration_sources",
  "configuration_source_save",
  "configuration_source_selection",
  "configuration_source_test",
  "configuration_source_test_all",
  "configuration_apply",
  "configuration_apply_state",
  "configuration_apply_cancel",
] as const;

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
      [
        ...QUERY_TOOLS,
        ...MAINTENANCE_TOOLS,
        ...SHARED_VIEW_TOOLS,
        ...WRITING_TOOLS,
      ].map((t) => [t.name, t]),
    );
    const catalogNames = [
      ...HTTP_CORE_TOOL_NAMES,
      ...HTTP_ON_DEMAND_TOPICS.flatMap((t) => t.tools),
    ];
    expect(new Set(catalogNames).size).toBe(catalogNames.length);
    expect(catalogNames.length).toBe(130);
    expect(new Set(catalogNames)).toEqual(new Set(declared.keys()));
    for (const promoted of ["find", "check_quote", "jobs", "annotate"])
      expect(HTTP_CORE_TOOL_NAMES).toContain(promoted);
    for (const removed of REMOVED_CONFIG_TOOLS)
      expect(declared.has(removed)).toBe(false);

    // Paid-model initiation tools name usage_estimate in their descriptions.
    for (const paidTool of [
      "archive_manage",
      "translate_document",
      "tags_manage",
      "submit_processor",
      "submit_processing",
      "recognize_literatures",
      "proofread_build",
      "create_task",
      "control_task",
    ]) {
      expect(declared.get(paidTool)?.description, paidTool).toContain(
        "usage_estimate",
      );
    }

    // Discovery tool annotations match spec.
    const more = HTTP_DISCOVERY_TOOLS.find((t) => t.name === "more_tools")!;
    expect(more.annotations?.readOnlyHint).toBe(true);
    expect("destructiveHint" in (more.annotations ?? {})).toBe(false);
    expect(more.annotations?.openWorldHint).toBe(false);

    const readOnlyInvoke = HTTP_DISCOVERY_TOOLS.find(
      (t) => t.name === "call_readonly_tool",
    )!;
    expect(readOnlyInvoke.annotations?.readOnlyHint).toBe(true);
    expect("destructiveHint" in (readOnlyInvoke.annotations ?? {})).toBe(false);
    expect(readOnlyInvoke.annotations?.openWorldHint).toBe(false);

    for (const writeName of ["call_write_tool", "call_tool"] as const) {
      const invoke = HTTP_DISCOVERY_TOOLS.find((t) => t.name === writeName)!;
      expect(invoke.annotations?.readOnlyHint).toBe(false);
      expect(invoke.annotations?.destructiveHint).toBe(true);
      expect(invoke.annotations?.openWorldHint).toBe(true);
    }

    // Every listed HTTP tool description <= 400 chars and full tools/list JSON <= 28,000 chars.
    const listed = [
      ...HTTP_CORE_TOOL_NAMES.map((name) => declared.get(name)!),
      ...HTTP_DISCOVERY_TOOLS,
    ];
    expect(listed).toHaveLength(22);
    for (const item of listed) {
      expect(
        (item.description ?? "").length,
        `${item.name} description length ${(item.description ?? "").length}`,
      ).toBeLessThanOrEqual(400);
    }
    // What a listed tool names is listed too: an agent sees no other. Were one
    // needed that is not, it is let through here with the reason.
    const unlisted: Readonly<Record<string, readonly string[]>> = {},
      hidden = new RegExp(
        `\\b(?:${[...declared.keys()].filter((name) => !listed.some((t) => t.name === name)).join("|")})\\b`,
        "gu",
      );
    for (const item of listed)
      expect(
        [...(JSON.stringify(item).match(hidden) ?? [])].filter(
          (name) => !unlisted[item.name]?.includes(name),
        ),
        item.name,
      ).toEqual([]);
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
      httpAccess: {
        actor: "mcp:web-key",
        key: () => ({ tier: "network-process" }),
      },
      sharedView,
      writing: { ask: () => Promise.reject(new Error("not asked")) },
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

      // HTTP tools/list: exactly 22 tools (18 core + 4 discovery) and <= 28,000 chars serialized.
      const httpList = await httpClient.listTools();
      expect(httpList.tools).toHaveLength(22);
      expect(httpList.tools.map((t) => t.name)).toEqual([
        ...SPEC_CORE_TOOLS,
        "more_tools",
        "call_readonly_tool",
        "call_write_tool",
        "call_tool",
      ]);
      for (const moved of MOVED_TO_ON_DEMAND)
        expect(httpList.tools.map((t) => t.name)).not.toContain(moved);
      expect(JSON.stringify(httpList).length).toBeLessThanOrEqual(28_000);
      for (const t of httpList.tools) {
        expect((t.description ?? "").length, t.name).toBeLessThanOrEqual(400);
      }

      // stdio tools/list: all query + maintenance tools, NO discovery tools, NO removed config tools.
      const stdioList = await stdioClient.listTools();
      const stdioNames = stdioList.tools.map((t) => t.name);
      expect(stdioNames).toEqual(
        [...QUERY_TOOLS, ...MAINTENANCE_TOOLS].map((t) => t.name),
      );
      for (const discovery of [
        "more_tools",
        "call_readonly_tool",
        "call_write_tool",
        "call_tool",
      ])
        expect(stdioNames).not.toContain(discovery);
      for (const removed of REMOVED_CONFIG_TOOLS) {
        expect(stdioNames).not.toContain(removed);
        expect(httpList.tools.map((t) => t.name)).not.toContain(removed);
        const directRejected = await httpClient.callTool({
          name: removed,
          arguments: {},
        });
        expect(directRejected.isError, removed).toBe(true);
        expect(directRejected.structuredContent, removed).toMatchObject({
          result: { failure: { code: "unknown-tool" } },
        });
      }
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

      const MIGRATED_DSL: Readonly<Record<string, Schema<unknown>>> = {
        search_library: SEARCH_LIBRARY_TOOL_SCHEMA,
        library_counts: LIBRARY_COUNTS_TOOL_SCHEMA,
        collect_literatures: COLLECT_LITERATURES_TOOL_SCHEMA,
        uncollect_literatures: COLLECT_LITERATURES_TOOL_SCHEMA,
        acquire_pdf_preview: ACQUIRE_PDF_PREVIEW_TOOL_SCHEMA,
        shared_view_show: SHARED_VIEW_SHOW_TOOL_SCHEMA,
        tags_query: TAGS_QUERY_TOOL_SCHEMA,
        folders_query: FOLDERS_QUERY_TOOL_SCHEMA,
        folders_manage: FOLDERS_MANAGE_TOOL_SCHEMA,
        marks_query: MARKS_QUERY_TOOL_SCHEMA,
        marks_manage: MARKS_MANAGE_TOOL_SCHEMA,
        notes_query: NOTES_QUERY_TOOL_SCHEMA,
        document_read: DOCUMENT_READ_TOOL_SCHEMA,
        search_context: SEARCH_CONTEXT_TOOL_SCHEMA,
        archive_manage: ARCHIVE_MANAGE_TOOL_SCHEMA,
      };
      const asRootObject = (js: Record<string, unknown>) =>
        Object.hasOwn(js, "type") ? js : { type: "object", ...js };

      // more_tools with a valid topic -> wire shape for DSL tools, exact stdio def otherwise.
      const readingReply = await httpClient.callTool({
        name: "more_tools",
        arguments: { topic: "reading" },
      });
      expect(readingReply.isError).not.toBe(true);
      const readingTools = (
        readingReply.structuredContent as {
          result: {
            topic: string;
            tools: {
              name: string;
              description?: string;
              annotations?: unknown;
              inputSchema: unknown;
            }[];
          };
        }
      ).result;
      expect(readingTools.topic).toBe("reading");
      expect(readingTools.tools.map((t) => t.name)).toEqual(
        SPEC_TOPICS.reading,
      );
      // Those about open Web pages are declared once and not offered over stdio.
      const stdioByName = new Map(
        [...SHARED_VIEW_TOOLS, ...stdioList.tools].map((t) => [t.name, t]),
      );
      for (const def of readingTools.tools) {
        const stdioDef = stdioByName.get(def.name)!;
        const dsl = MIGRATED_DSL[def.name];
        if (dsl) {
          expect(def.name).toBe(stdioDef.name);
          expect(def.description).toBe(stdioDef.description);
          expect(def.annotations).toEqual(stdioDef.annotations);
          expect(def.inputSchema).toEqual(
            asRootObject(
              toJsonSchema(dsl, { mode: "wire", stubs: LIBRARY_QUERY_STUBS }),
            ),
          );
        } else {
          expect(def).toEqual(stdioDef);
        }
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

      // Migrated tools emit wire in tools/list and more_tools({ topic }), strict in more_tools({ tool }) and stdio.
      const MIGRATED_TOOLS = Object.keys(MIGRATED_DSL);
      expect([...TOOL_STRICT_SCHEMAS.keys()].sort()).toEqual(
        [...MIGRATED_TOOLS].sort(),
      );
      expect(JSON.stringify(stdioList.tools)).not.toContain("more_tools");
      const tagsWire = httpList.tools.find((t) => t.name === "tags_query")!
        .inputSchema as unknown as {
        properties: { request: { description?: string } };
      };
      expect(tagsWire.properties.request.description).toContain(
        "(list|search){",
      );
      expect(tagsWire.properties.request.description).not.toContain(
        "Per-op schema:",
      );
      const organizeReply = await httpClient.callTool({
        name: "more_tools",
        arguments: { topic: "organize" },
      });
      const marksWire = (
        organizeReply.structuredContent as {
          result: { tools: { name: string; inputSchema: unknown }[] };
        }
      ).result.tools.find((t) => t.name === "marks_manage")!.inputSchema as {
        properties: { request: { description?: string } };
      };
      expect(marksWire.properties.request.description).toContain("create{");
      expect(marksWire.properties.request.description).toContain(
        "sha256:sha256",
      );
      expect(marksWire.properties.request.description).toContain(
        "end_utf8:int 1..",
      );
      const docWire = readingTools.tools.find(
        (t) => t.name === "document_read",
      )!.inputSchema as unknown as {
        properties: { request: { description?: string } };
      };
      expect(docWire.properties.request.description).toContain("describe{");
      expect(docWire.properties.request.description).toContain(
        "doc_id xor lit_id",
      );
      const ctxWire = readingTools.tools.find(
        (t) => t.name === "search_context",
      )!.inputSchema as unknown as {
        properties: {
          kind: { enum: string[] };
          request: { type: string; description?: string };
        };
        required: string[];
      };
      expect(ctxWire.properties.kind.enum).toEqual(["material", "knowledge"]);
      expect(ctxWire.required).toEqual(["kind", "request"]);
      expect(ctxWire.properties.request.description).toContain("material{");
      expect(ctxWire.properties.request.description).toContain("knowledge{");

      // DSL-backed tools skip Ajv pre-validation and surface contract parser errors directly.
      const docMissingLimit = await httpClient.callTool({
        name: "document_read",
        arguments: {
          operation: "outline",
          request: { document_version_id: randomUUID(), cursor: null },
        },
      });
      expect(docMissingLimit.isError).toBe(true);
      expect(
        (
          docMissingLimit.structuredContent as {
            result: {
              failure: {
                code: string;
                fields: { path: string; reason: string }[];
              };
            };
          }
        ).result.failure,
      ).toMatchObject({
        code: "invalid-contract",
        fields: [{ path: "request.limit", reason: "missing required field" }],
      });
      const docUnknownOp = await httpClient.callTool({
        name: "document_read",
        arguments: { operation: "bogus", request: {} },
      });
      expect(docUnknownOp.isError).toBe(true);
      expect(
        (
          docUnknownOp.structuredContent as {
            result: { failure: { code: string; fields: { path: string }[] } };
          }
        ).result.failure,
      ).toMatchObject({
        code: "invalid-contract",
        fields: [{ path: "operation" }],
      });
      for (const [toolName, badArgs, expectedPath] of [
        [
          "marks_manage",
          { operation: "update", request: {} },
          "request.mark_id",
        ],
        ["tags_query", { operation: "show", request: {} }, "request.tag_id"],
      ] as const) {
        const res = await httpClient.callTool({
          name: toolName,
          arguments: badArgs,
        });
        expect(res.isError, toolName).toBe(true);
        expect(
          (
            res.structuredContent as {
              result: { failure: { code: string; fields: { path: string }[] } };
            }
          ).result.failure,
        ).toMatchObject({
          code: "invalid-contract",
          fields: [{ path: expectedPath }],
        });
      }
      const oldArchiveStep = await httpClient.callTool({
        name: "archive_manage",
        arguments: {
          operation: "build",
          request: {
            schema_version: 2,
            selector: { kind: "literatures", literature_ids: [randomUUID()] },
            mode: "full",
            from_step: "document",
            idempotency_key: "old-step",
          },
        },
      });
      expect(oldArchiveStep.isError).toBe(true);
      expect(oldArchiveStep.structuredContent).toMatchObject({
        result: { failure: { code: "archive-contract-obsolete" } },
      });
      const searchWire = readingTools.tools.find(
        (t) => t.name === "search_library",
      )!.inputSchema as unknown as {
        anyOf: { properties?: { query?: object } }[];
      };
      expect(searchWire.anyOf[1]?.properties?.query).toHaveProperty(
        "properties",
      );
      for (const stubbed of ["library_counts", "shared_view_show"]) {
        const schema = [...httpList.tools, ...readingTools.tools].find(
          (t) => t.name === stubbed,
        )!.inputSchema;
        expect(JSON.stringify(schema), stubbed).toContain(
          "search_library.query",
        );
        expect(JSON.stringify(schema), stubbed).toContain("more_tools({tool})");
      }
      for (const [topic, toolName] of [
        ["organize", "collect_literatures"],
        ["organize", "uncollect_literatures"],
        ["intake", "acquire_pdf_preview"],
      ] as const) {
        const topicReply = await httpClient.callTool({
          name: "more_tools",
          arguments: { topic },
        });
        const def = (
          topicReply.structuredContent as {
            result: { tools: { name: string; inputSchema: unknown }[] };
          }
        ).result.tools.find((t) => t.name === toolName)!;
        expect(JSON.stringify(def.inputSchema), toolName).toContain(
          "search_library.query",
        );
        expect(JSON.stringify(def.inputSchema), toolName).toContain(
          "more_tools({tool})",
        );
      }
      const independentStrict = (schema: Schema<unknown>) => {
        const js = toJsonSchema(schema, { mode: "strict" });
        return Object.hasOwn(js, "type") ? js : { type: "object", ...js };
      };
      for (const target of [...MIGRATED_TOOLS, ...MOVED_TO_ON_DEMAND]) {
        const single = await httpClient.callTool({
          name: "more_tools",
          arguments: { tool: target },
        });
        expect(single.isError, target).not.toBe(true);
        const dsl = MIGRATED_DSL[target],
          def = stdioByName.get(target);
        const expectedDef = dsl
          ? { ...def, inputSchema: independentStrict(dsl) }
          : def;
        expect(
          (single.structuredContent as { result: unknown }).result,
          target,
        ).toEqual(expectedDef);
      }
      for (const badArgs of [
        { topic: "intake", tool: "intake_batches" },
        { tool: "totally_nonexistent_tool" },
        { tool: REMOVED_CONFIG_TOOLS[0] },
      ]) {
        const bad = await httpClient.callTool({
          name: "more_tools",
          arguments: badArgs,
        });
        expect(bad.isError, JSON.stringify(badArgs)).toBe(true);
        expect(bad.structuredContent).toMatchObject({
          result: { failure: { code: "mcp-input-invalid" } },
        });
      }

      // Structural tier guard: every HTTP on-demand tool matches call_readonly_tool gating.
      for (const toolName of HTTP_ON_DEMAND_TOPICS.flatMap((t) => t.tools)) {
        const tier = classifyMcpToolCall(toolName, {});
        expect(tier, toolName).not.toBeNull();
        const res = await httpClient.callTool({
          name: "call_readonly_tool",
          arguments: { name: toolName, arguments: {} },
        });
        const failure = res.isError
          ? (
              res.structuredContent as {
                result?: {
                  failure?: {
                    code?: string;
                    message?: string;
                    data?: { hint?: string };
                  };
                };
              }
            )?.result?.failure
          : undefined;
        if (tier === "read") {
          expect(failure?.data?.hint ?? "", toolName).not.toContain(
            "is not read-only",
          );
          expect(failure?.message ?? "", toolName).not.toContain(
            "call_write_tool",
          );
        } else {
          expect(res.isError, toolName).toBe(true);
          expect(failure?.code, toolName).toBe("mcp-input-invalid");
          expect(failure?.data?.hint ?? "", toolName).toContain(
            "is not read-only",
          );
          expect(failure?.data?.hint ?? "", toolName).toContain(
            "call_write_tool",
          );
        }
      }

      // REQUEST_WRAPPED_TOOLS path qualification matches actual server unwrapping.
      for (const [toolName, badArgs, expectedPath] of [
        [
          "intake_batches",
          { request: { operation: "bogus", request: {} } },
          "request.intake",
        ],
        ["tags_manage", { operation: "assign", request: {} }, "tag"],
        ["filters_manage", { operation: "create", request: {} }, "tag"],
      ] as const) {
        const res = await httpClient.callTool({
          name: toolName,
          arguments: badArgs,
        });
        expect(res.isError, toolName).toBe(true);
        const fields = (
          res.structuredContent as {
            result: { failure: { fields?: { path: string }[] } };
          }
        ).result.failure.fields;
        expect(fields?.[0]?.path, toolName).toBe(expectedPath);
      }

      // call_readonly_tool: read-only on-demand tool matches direct stdio call.
      const directFilters = await stdioClient.callTool({
        name: "filters_query",
        arguments: { operation: "list", request: {} },
      });
      const viaReadOnly = await httpClient.callTool({
        name: "call_readonly_tool",
        arguments: {
          name: "filters_query",
          arguments: { operation: "list", request: {} },
        },
      });
      expect(viaReadOnly.isError).not.toBe(true);
      expect(viaReadOnly.structuredContent).toEqual(
        directFilters.structuredContent,
      );

      // call_readonly_tool: rejects write, network, model, and maintenance tools server-side.
      for (const [deniedTool, deniedArgs] of [
        [
          "filters_manage",
          {
            operation: "create",
            request: { name: "Blocked", query: {}, sort: "title-asc" },
          },
        ],
        ["lookup_metadata", { literature_ids: [randomUUID()] }],
        ["tags_manage", { operation: "build", request: {} }],
        ["refresh_index", {}],
      ] as const) {
        const denied = await httpClient.callTool({
          name: "call_readonly_tool",
          arguments: { name: deniedTool, arguments: deniedArgs },
        });
        expect(denied.isError, deniedTool).toBe(true);
        expect(denied.structuredContent, deniedTool).toMatchObject({
          result: {
            failure: {
              code: "mcp-input-invalid",
              data: { hint: expect.stringContaining("call_write_tool") },
            },
          },
        });
      }

      // call_write_tool (and alias call_tool): write tool executes and records its real operation in operation_records.
      const filterCreate = await httpClient.callTool({
        name: "call_write_tool",
        arguments: {
          name: "filters_manage",
          arguments: {
            operation: "create",
            request: { name: "On-demand filter", query: {}, sort: "title-asc" },
          },
        },
      });
      expect(filterCreate.isError).not.toBe(true);
      const filterCreateAlias = await httpClient.callTool({
        name: "call_tool",
        arguments: {
          name: "filters_manage",
          arguments: {
            operation: "create",
            request: { name: "Alias filter", query: {}, sort: "title-asc" },
          },
        },
      });
      expect(filterCreateAlias.isError).not.toBe(true);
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
      expect(
        ops.every(
          (row) =>
            row.operation !== "call_tool" &&
            row.operation !== "call_write_tool",
        ),
      ).toBe(true);
      expect(ops.every((row) => row.actor === "mcp:web-key")).toBe(true);

      // call_tool / call_write_tool / call_readonly_tool: core tool, discovery tool, and unknown tool -> mcp-input-invalid + data.hint.
      for (const [badName, expectedHintSub] of [
        ["status", "core tool"],
        ["find", "core tool"],
        ["check_quote", "core tool"],
        ["jobs", "core tool"],
        ["annotate", "core tool"],
        ["more_tools", "discovery tool"],
        ["call_readonly_tool", "discovery tool"],
        ["call_write_tool", "discovery tool"],
        ["call_tool", "discovery tool"],
        ["totally_nonexistent_tool", "more_tools"],
      ] as const) {
        const rejected = await httpClient.callTool({
          name: "call_write_tool",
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

  it("classifies tool + sub-operation tiers consistently for 1-D4 and 1-D2 reuse", () => {
    expect(classifyMcpToolCall("filters_query", { operation: "list" })).toBe(
      "read",
    );
    expect(classifyMcpToolCall("tags_manage", { operation: "assign" })).toBe(
      "organize-intake",
    );
    expect(classifyMcpToolCall("tags_manage", { operation: "build" })).toBe(
      "network-process",
    );
    expect(
      classifyMcpToolCall("archive_manage", {
        operation: "resolve",
        request: { resolution: "acknowledge" },
      }),
    ).toBe("organize-intake");
    expect(
      classifyMcpToolCall("archive_manage", {
        operation: "resolve",
        request: { resolution: "redo" },
      }),
    ).toBe("network-process");
    expect(classifyMcpToolCall("control_task", { action: "pause" })).toBe(
      "organize-intake",
    );
    expect(classifyMcpToolCall("control_task", { action: "run" })).toBe(
      "network-process",
    );
    expect(classifyMcpToolCall("rebuild_index", {})).toBe("network-process");
    expect(classifyMcpToolCall("configuration_publish", {})).toBeNull();
  });

  it("returns only allowlisted public configuration fields from configuration_read (single and layered)", async () => {
    const sysHome = await mkdtemp(join(tmpdir(), "sciretriever-pubcfg-sys-"));
    const memberHome = await mkdtemp(
      join(tmpdir(), "sciretriever-pubcfg-member-"),
    );
    const secret = "synthetic-secret-never-appear-in-config-read";
    const privateModelUrl = "https://private-model.example.invalid/v1";
    const privateParserUrl = "https://private-parser.example.invalid/v2";
    const privateProxy = "http://127.0.0.1:18888";
    try {
      const sysOwner = new TypeScriptConfigurationOwner(sysHome);
      const published = await sysOwner.publish(
        [
          "[network]",
          `proxy = "${privateProxy}"`,
          "[providers.fixture]",
          'api = "openai-responses"',
          `base_url = "${privateModelUrl}"`,
          '[models."fixture/chat"]',
          "shared = true",
          "[defaults]",
          'model = "fixture/chat"',
          "[parsing]",
          'connection_mode = "remote"',
          `base_url = "${privateParserUrl}"`,
          'model_identity = "mineru-3.4.4-vlm"',
          "remote_upload_authorized = true",
          "shared = true",
        ].join("\n"),
        "missing",
        ["network", "providers", "models", "defaults", "parsing"],
      );
      await sysOwner.credential(
        {
          namespace: "model",
          target: "fixture",
          kind: "set",
          value: secret,
        },
        published.revision,
      );

      const layeredOwner = new LayeredConfigurationOwner(sysHome, memberHome);
      for (const [label, owner] of [
        ["single", sysOwner],
        ["layered", layeredOwner],
      ] as const) {
        const host = createMcpServer({
          home: label === "single" ? sysHome : memberHome,
          ...(label === "layered" ? { systemHome: sysHome } : {}),
          configurationOwner: owner,
        });
        const client = new Client({ name: `pubcfg-${label}`, version: "1" });
        const [cTr, sTr] = InMemoryTransport.createLinkedPair();
        try {
          await Promise.all([host.connect(sTr), client.connect(cTr)]);
          const res = await client.callTool({
            name: "configuration_read",
            arguments: {},
          });
          expect(res.isError, label).not.toBe(true);
          const raw = JSON.stringify(res.structuredContent);
          for (const forbidden of [
            secret,
            privateModelUrl,
            privateParserUrl,
            privateProxy,
            sysHome,
            memberHome,
          ])
            expect(raw, `${label} must not leak ${forbidden}`).not.toContain(
              forbidden,
            );

          const payload = (
            res.structuredContent as { result: Record<string, unknown> }
          ).result;
          const allowedRootKeys = new Set([
            "revision",
            "configuration",
            "services",
            "assignments",
            "admin_default",
            "parsing",
            "available_models",
          ]);
          for (const key of Object.keys(payload))
            expect(allowedRootKeys.has(key), `${label} root.${key}`).toBe(true);

          const cfg = payload.configuration as Record<string, unknown>;
          expect(Object.keys(cfg).sort()).toEqual([
            "analyze",
            "browser",
            "defaults",
            "execution",
            "library",
            "models",
            "parsing",
            "proofread",
            "sources",
            "tags",
            "translation",
          ]);
          expect(
            Object.keys(cfg.parsing as Record<string, unknown>).sort(),
          ).toEqual([
            "archive_profile",
            "connection_mode",
            "model_identity",
            "remote_upload_authorized",
            "shared",
          ]);
          expect(
            Object.keys(cfg.browser as Record<string, unknown>).sort(),
          ).toEqual(["enabled", "max_concurrency", "model"]);
          const sources = cfg.sources as {
            metadata: Record<string, unknown>;
            acquisition: Record<string, unknown>;
          };
          expect(Object.keys(sources).sort()).toEqual([
            "acquisition",
            "metadata",
          ]);
          for (const k of Object.keys(sources.metadata))
            expect(["mode", "providers", "limit"]).toContain(k);
          expect(Object.keys(sources.acquisition).sort()).toEqual([
            "mode",
            "providers",
          ]);
          if (Array.isArray(payload.available_models)) {
            const allowedModelKeys = new Set([
              "reference",
              "source",
              "provider",
              "model",
              "api",
              "image",
              "stream",
              "reasoning",
              "reasoning_levels",
              "adaptive_thinking",
              "last_test",
              "shared",
            ]);
            for (const entry of payload.available_models as Record<
              string,
              unknown
            >[])
              for (const k of Object.keys(entry))
                expect(
                  allowedModelKeys.has(k),
                  `${label} available_models.${k}`,
                ).toBe(true);
          }
        } finally {
          await client.close();
          await host.close();
        }
      }
    } finally {
      await rm(sysHome, { recursive: true, force: true });
      await rm(memberHome, { recursive: true, force: true });
    }
  });

  it("defaults discover_citations result_limit to 200 and echoes effective limits on discover_citations and discover_metadata", async () => {
    const emptyPort = {
      provider_name: "crossref",
      open_topic_search: () => ({
        pull_raw_item: () => null,
        convert_raw_item: () => ({ observations: [], relations: [] }),
      }),
      open_reference_query: () => ({
        pull_raw_item: () => null,
        convert_raw_item: () => ({ observations: [], relations: [] }),
      }),
    };
    const env = await coreProcessingFixture({
      offline: true,
      analysisModel: false,
      metadata: {
        topic_search_ports: [emptyPort],
        reference_query_ports: [emptyPort],
      },
    });
    const host = createMcpServer({
      home: env.home,
      maintenance: true,
      applicationFactory: async () => env.app,
    });
    const client = new Client({ name: "discover-limits", version: "1" });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([host.connect(sTr), client.connect(cTr)]);
      const citeDefault = await client.callTool({
        name: "discover_citations",
        arguments: { seed_literature_id: env.parseRequest.literature_id },
      });
      expect(citeDefault.isError).not.toBe(true);
      expect(citeDefault.structuredContent).toEqual({
        protocol_version: 1,
        result: {
          job_id: expect.any(String),
          result_limit: 200,
          scan_limit: null,
        },
      });

      const citeUnlimited = await client.callTool({
        name: "discover_citations",
        arguments: {
          seed_literature_id: env.parseRequest.literature_id,
          result_limit: null,
          scan_limit: 30,
        },
      });
      expect(citeUnlimited.isError).not.toBe(true);
      expect(citeUnlimited.structuredContent).toEqual({
        protocol_version: 1,
        result: {
          job_id: expect.any(String),
          result_limit: null,
          scan_limit: 30,
        },
      });

      const topicDefault = await client.callTool({
        name: "discover_metadata",
        arguments: { query: "effective limit check" },
      });
      expect(topicDefault.isError).not.toBe(true);
      expect(topicDefault.structuredContent).toEqual({
        protocol_version: 1,
        result: {
          job_id: expect.any(String),
          scan_limit: 500,
          providers: [{ provider_name: "crossref", scan_limit: 500 }],
        },
      });
    } finally {
      await client.close();
      await host.close();
      await env.close();
    }
  }, 30_000);
});
