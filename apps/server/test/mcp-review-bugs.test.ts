import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { ArchiveOrchestrator } from "../src/archive/orchestrator.js";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { CONFIGURATION_SECTIONS } from "../src/configuration/owner.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { withActivity } from "../src/logging/activity.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  BROWSER_MAINTENANCE_TOOLS,
  BROWSER_QUERY_TOOLS,
  MAINTENANCE_TOOLS,
  QUERY_TOOLS,
  SHARED_VIEW_TOOLS,
} from "../src/mcp/tools.js";

const EXPECTED_DESTRUCTIVE_TOOLS = new Set([
  "configuration_apply",
  "configuration_apply_cancel",
  "configuration_source_save",
  "configuration_source_selection",
  "configuration_publish",
  "configuration_credential",
  "filters_manage",
  "folders_manage",
  "marks_manage",
  "attachments_manage",
  "notes_manage",
  "library_trash_manage",
  "uncollect_literatures",
  "intake_batch_withdraw",
  "tags_manage",
  "metadata_edit",
  "archive_arrangement_edit",
  "archive_manage",
  "duplicates_merge",
  "proofread_save",
  "discard_pdf_upload",
  "control_task",
  "rebuild_index",
  "rebuild_library_search",
  "rebuild_processor_index",
  "cancel_extraction",
  "cleanup_extractions",
  "runtime_control_task",
  "browser_control",
  "browser_cancel_guidance",
  "browser_abandon_candidate",
]);

describe("MCP and task review bug regressions (Task 25)", () => {
  it("enforces C-1 readOnlyHint, C-2 destructiveHint/openWorldHint, C-3 configuration sections, C-4 retired tools, and C-7 descriptions", () => {
    const allTools = [
      ...QUERY_TOOLS,
      ...MAINTENANCE_TOOLS,
      ...SHARED_VIEW_TOOLS,
      ...BROWSER_QUERY_TOOLS,
      ...BROWSER_MAINTENANCE_TOOLS,
    ];

    // C-1: MAINTENANCE_TOOLS contains no read-only tools (read_extraction / read_extraction_receipt live in QUERY_TOOLS).
    const maintenanceReadOnly = MAINTENANCE_TOOLS.filter(
      (tool) => tool.annotations?.readOnlyHint === true,
    ).map((tool) => tool.name);
    expect(maintenanceReadOnly).toEqual([]);
    expect(QUERY_TOOLS.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["read_extraction", "read_extraction_receipt"]),
    );

    for (const writeName of [
      "archive_arrangement_edit",
      "document_annotate",
      "document_publish_proofread",
      "proofread_build",
    ]) {
      const t = MAINTENANCE_TOOLS.find((item) => item.name === writeName);
      expect(t, writeName).toBeDefined();
      expect(t!.annotations?.readOnlyHint).toBe(false);
    }

    // C-1: all QUERY_TOOLS are read-only, omit destructiveHint, and have openWorldHint: false.
    for (const t of QUERY_TOOLS) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      expect("destructiveHint" in (t.annotations ?? {}), t.name).toBe(false);
      expect(t.annotations?.openWorldHint, t.name).toBe(false);
    }

    // C-2: every read-only tool omits destructiveHint; write tools set destructiveHint explicitly.
    for (const t of allTools) {
      if (t.annotations?.readOnlyHint) {
        expect("destructiveHint" in (t.annotations ?? {}), t.name).toBe(false);
      } else {
        expect(typeof t.annotations?.destructiveHint, t.name).toBe("boolean");
        expect(t.annotations?.destructiveHint, t.name).toBe(
          EXPECTED_DESTRUCTIVE_TOOLS.has(t.name),
        );
      }
    }
    const actualDestructive = allTools
      .filter((t) => t.annotations?.destructiveHint === true)
      .map((t) => t.name);
    expect(new Set(actualDestructive)).toEqual(EXPECTED_DESTRUCTIVE_TOOLS);

    // Local write tools keep openWorldHint: false; network/model/parser tools set true.
    const byName = new Map(allTools.map((t) => [t.name, t]));
    for (const localWrite of [
      "form_drafts",
      "filters_manage",
      "folders_manage",
      "marks_manage",
      "metadata_edit",
      "document_annotate",
      "document_publish_proofread",
      "archive_arrangement_edit",
      "import_bibliography",
      "create_task",
      "shared_view_show",
    ]) {
      expect(
        byName.get(localWrite)!.annotations?.openWorldHint,
        localWrite,
      ).toBe(false);
    }
    for (const externalWrite of [
      "acquire_pdf",
      "discover_metadata",
      "add_literatures",
      "proofread_build",
      "translate_document",
      "archive_manage",
      "submit_processing",
      "submit_processor",
      "configuration_probe",
    ]) {
      expect(
        byName.get(externalWrite)!.annotations?.openWorldHint,
        externalWrite,
      ).toBe(true);
    }

    // C-3: configuration_publish sections enum matches CONFIGURATION_SECTIONS.
    const isRecord = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null;
    const readPath = (value: unknown, ...keys: string[]): unknown => {
      let current: unknown = value;
      for (const key of keys) {
        if (!isRecord(current)) return undefined;
        current = current[key];
      }
      return current;
    };
    expect(
      readPath(
        byName.get("configuration_publish")!.inputSchema,
        "properties",
        "sections",
        "items",
        "enum",
      ),
    ).toEqual([...CONFIGURATION_SECTIONS]);

    // C-4: retired v1 tools are removed.
    for (const retired of [
      "document_role",
      "proofread_decide",
      "proofread_revoke",
    ]) {
      expect(byName.has(retired), retired).toBe(false);
    }

    // C-7: tool descriptions and schemas match real contracts.
    const readRefs = byName.get("read_references")!;
    expect(readRefs.description).not.toContain("LibraryReferenceRequest");
    expect(readRefs.description).toContain("reference-texts");
    expect(
      readPath(readRefs.inputSchema, "properties", "request", "required"),
    ).toEqual(["literature_id", "direction"]);

    expect(byName.get("shared_view_query")!.description).toContain(
      "{enabled, views, shows}",
    );
    expect(byName.get("commit_pdf_upload")!.description).not.toContain(
      "stdio only",
    );
    expect(byName.get("intake_batch_report")!.description).not.toContain(
      "not MCP",
    );
    expect(byName.get("form_drafts")!.description).not.toContain(
      "Requires operate",
    );
    const addLit = byName.get("add_literatures")!;
    expect(addLit.description).toContain("from_reference");
    expect(
      readPath(addLit.inputSchema, "properties", "lines", "maxItems"),
    ).toBe(200);
  });

  it("returns actionable field errors without echoing secrets, separates document_read input errors from document-invalid, rejects retired tools, and defaults search_library query.text sort to relevance", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-review-"));
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    const queryApp = await createQueryApplication(home);
    const host = createMcpServer({
      home,
      maintenance: true,
      sharedApplications: true,
      applicationFactory: async () => app,
      queryFactory: async () => queryApp,
    });
    const client = new Client({ name: "mcp-review-test", version: "1" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([
        host.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const imported = await client.callTool({
        name: "import_bibliography",
        arguments: {
          format: "bibtex",
          content:
            "@article{target,title={Synthetic quantum photonics benchmark},year={2022},doi={10.5555/target.2022}}\n" +
            "@article{newer,title={Unrelated newer baseline paper about catalysis},year={2026},doi={10.5555/newer.2026}}\n",
          file_name: "fixture.bib",
        },
      });
      expect(imported.isError).not.toBe(true);
      const importedResult = (
        imported.structuredContent as {
          result: {
            created_literatures?: readonly { literature_id: string }[];
          };
        }
      ).result;
      const targetLitId =
        importedResult.created_literatures?.[0]?.literature_id;

      // C-4: retired tools are not listed and return unknown-tool if called.
      const listed = await client.listTools();
      for (const retired of [
        "document_role",
        "proofread_decide",
        "proofread_revoke",
      ]) {
        expect(listed.tools.some((t) => t.name === retired)).toBe(false);
        const called = await client.callTool({
          name: retired,
          arguments: {},
        });
        expect(called.isError).toBe(true);
        expect(called.structuredContent).toMatchObject({
          result: { failure: { code: "unknown-tool" } },
        });
      }

      // U-1: Ajv schema errors return field paths & reasons without echoing secret values.
      const secretMarker = "SECRET-VALUE-DO-NOT-ECHO-9981";
      const badSchema = await client.callTool({
        name: "read_literature",
        arguments: { literature_id: "not-a-uuid", secret: secretMarker },
      });
      expect(badSchema.isError).toBe(true);
      expect(JSON.stringify(badSchema)).not.toContain(secretMarker);
      expect(JSON.stringify(badSchema)).not.toContain("not-a-uuid");
      const badSchemaFailure = (
        badSchema.structuredContent as {
          result: {
            failure: {
              code: string;
              message: string;
              fields: { path: string; reason: string }[];
            };
          };
        }
      ).result.failure;
      expect(badSchemaFailure.code).toBe("invalid-request");
      expect(badSchemaFailure.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "literature_id" }),
          expect.objectContaining({ path: "secret", reason: "unknown field" }),
        ]),
      );
      expect(badSchemaFailure.message).toContain("Invalid tool arguments");

      // C-5: document_read outline missing limit/cursor returns invalid-contract + fields, NOT document-invalid.
      const missingOutlineFields = await client.callTool({
        name: "document_read",
        arguments: {
          operation: "outline",
          request: { document_version_id: randomUUID() },
        },
      });
      expect(missingOutlineFields.isError).toBe(true);
      const outlineFailure = (
        missingOutlineFields.structuredContent as {
          result: {
            failure: {
              code: string;
              message: string;
              fields: { path: string; reason: string }[];
            };
          };
        }
      ).result.failure;
      expect(outlineFailure.code).toBe("invalid-contract");
      expect(outlineFailure.code).not.toBe("document-invalid");
      expect(outlineFailure.fields).toEqual(
        expect.arrayContaining([
          { path: "request.limit", reason: "required" },
          { path: "request.cursor", reason: "required" },
        ]),
      );
      expect(outlineFailure.message).toContain("Request contract validation");

      // C-6: search_library with { query: { text } } and omitted sort defaults to relevance.
      const implicitRelevance = await client.callTool({
        name: "search_library",
        arguments: { query: { text: "Synthetic" }, limit: 10 },
      });
      const explicitRelevance = await client.callTool({
        name: "search_library",
        arguments: {
          query: { text: "Synthetic" },
          sort: "relevance",
          limit: 10,
        },
      });
      expect(implicitRelevance.isError).not.toBe(true);
      expect(explicitRelevance.isError).not.toBe(true);
      expect(implicitRelevance.structuredContent).toEqual(
        explicitRelevance.structuredContent,
      );
      expect(implicitRelevance.structuredContent).toMatchObject({
        result: {
          items: [
            {
              literature: {
                ...(targetLitId ? { literature_id: targetLitId } : {}),
                metadata: {
                  title: "Synthetic quantum photonics benchmark",
                },
              },
            },
          ],
        },
      });
    } finally {
      await client.close();
      await host.close();
      await queryApp.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("aligns archive-failed task failure retryable with blocking archive step stop.retryable (U-9)", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-u9-archive-"));
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    try {
      await withActivity({ actor: "mcp:test" }, () =>
        executeMaintenance(app, "import-bibliography", {
          format: "bibtex",
          content:
            "@article{u9,title={Synthetic archive failure paper},year={2024},doi={10.5555/u9.2024}}\n",
          file_name: "u9.bib",
        }),
      );
      const found = await app.library.search({
        query: { text: "Synthetic archive failure paper" },
        limit: 5,
      });
      const litId = found.items[0]?.literature.literature_id;
      expect(litId).toBeDefined();
      for (const retryable of [true, false] as const) {
        const spy = vi
          .spyOn(ArchiveOrchestrator.prototype, "buildLane1")
          .mockResolvedValueOnce({
            kind: "done",
            published: false,
            result: {
              schema_version: 2,
              literature_id: litId!,
              outcome: "failed",
              steps: [],
              issues: [
                {
                  issue_id: randomUUID(),
                  literature_id: litId!,
                  asset_id: null,
                  step: "arrange",
                  code: "archive-arrange-failed",
                  affects_readiness: true,
                  resolution: null,
                  detail: {
                    stop: {
                      code: retryable
                        ? "page-tools-unavailable"
                        : "archive-invalid-input",
                      retryable,
                    },
                  },
                  created_at: new Date().toISOString(),
                  resolved_at: null,
                },
              ],
              readiness: { ready: false, status: "blocked" },
            },
          } as never);
        try {
          const created = await app.processingTasks!.submit({
            schema_version: 1,
            idempotency_key: `u9-archive-${String(retryable)}`,
            operations: [
              {
                operation: "build-archive",
                request: {
                  schema_version: 2,
                  literature_id: litId!,
                  mode: "full",
                  from_step: null,
                },
              },
            ],
          });
          await app.processingTasks!.run(created.job_id);
          const detail = await app.processingTasks!.read(created.job_id);
          expect(detail.failures).toHaveLength(1);
          const firstFailure = detail.failures[0];
          const failureObj =
            typeof firstFailure === "object" &&
            firstFailure !== null &&
            "failure" in firstFailure &&
            typeof firstFailure.failure === "object" &&
            firstFailure.failure !== null
              ? (firstFailure.failure as Record<string, unknown>)
              : null;
          expect(failureObj).not.toBeNull();
          expect(failureObj?.code).toBe("archive-failed");
          expect(failureObj?.retryable).toBe(retryable);
          expect(failureObj?.reason).toContain(
            retryable ? "page-tools-unavailable" : "archive-invalid-input",
          );
        } finally {
          spy.mockRestore();
        }
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("B04: paginates MCP notes_query export-all within byte budget even when one paper holds >4 MiB of legal notes", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-b04-"));
    const app = await createApplication(home);
    const queryApp = await createQueryApplication(home);
    const mcp = createMcpServer({
      home,
      maintenance: true,
      sharedApplications: true,
      applicationFactory: async () => app,
      queryFactory: async () => queryApp,
    });
    const client = new Client({ name: "b04-test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await mcp.server.connect(serverTransport);
      await client.connect(clientTransport);

      const imported = await app.importSessions.importBibliography(
        Buffer.from(
          [
            "@article{big,title={Large Note Paper},doi={10.5555/b04-big}}",
            "@article{small,title={Following Paper},doi={10.5555/b04-small}}",
          ].join("\n"),
        ),
        "bibtex",
        "b04.bib",
        "web",
      );
      const [litA, litB] = imported.items.map((i) => i.literature_id!);
      await executeMaintenance(app, "attachments", {
        operation: "add-link",
        request: {
          literature_id: litA!,
          url: "https://example.invalid/supp",
          label: "Supplement",
        },
      });
      // 7 legal notes of 200,000 CJK chars each (~4.2 MiB total UTF-8, above MCP 4 MiB cap).
      const bigBody = "测".repeat(200_000);
      const expectedNoteIdsA: string[] = [];
      for (let i = 0; i < 7; i++) {
        const created = (await executeMaintenance(app, "notes", {
          operation: "create",
          request: {
            literature_id: litA!,
            title: `Big note ${i + 1}`,
            body: bigBody,
          },
        })) as { note_id: string };
        expectedNoteIdsA.push(created.note_id);
      }
      const noteB = (await executeMaintenance(app, "notes", {
        operation: "create",
        request: {
          literature_id: litB!,
          title: "Small note",
          body: "Short note body.",
        },
      })) as { note_id: string };

      const exportedNotesByLit = new Map<string, string[]>();
      const exportedLinksByLit = new Map<string, number>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await client.callTool({
          name: "notes_query",
          arguments: {
            operation: "export-all",
            request: { cursor, limit: 1 },
          },
        });
        expect(res.isError, JSON.stringify(res.structuredContent)).not.toBe(
          true,
        );
        pages++;
        const payload = (
          res.structuredContent as {
            result: {
              literatures: {
                literature_id: string;
                notes: { note_id: string; body: string }[];
                attachments: unknown[];
              }[];
              next_cursor: string | null;
            };
          }
        ).result;
        for (const entry of payload.literatures) {
          const list = exportedNotesByLit.get(entry.literature_id) ?? [];
          for (const n of entry.notes) list.push(n.note_id);
          exportedNotesByLit.set(entry.literature_id, list);
          exportedLinksByLit.set(
            entry.literature_id,
            (exportedLinksByLit.get(entry.literature_id) ?? 0) +
              entry.attachments.length,
          );
        }
        cursor = payload.next_cursor;
        expect(pages).toBeLessThan(15);
      } while (cursor !== null);

      expect(pages).toBeGreaterThanOrEqual(3);
      expect(exportedNotesByLit.get(litA!)).toEqual(expectedNoteIdsA);
      expect(exportedLinksByLit.get(litA!)).toBe(1);
      expect(exportedNotesByLit.get(litB!)).toEqual([noteB.note_id]);
    } finally {
      await client.close();
      await mcp.close();
      await queryApp.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("B11: enforces and documents UTF-8 byte limits on MCP import_bibliography with explicit byte counts", async () => {
    const tool = MAINTENANCE_TOOLS.find(
      (item) => item.name === "import_bibliography",
    )!;
    expect(tool.description).toContain("786,432 bytes");
    expect(tool.description).not.toContain("786,432 chars");
    expect(tool.description).toBeDefined();
    expect(tool.description!.length).toBeLessThanOrEqual(400);

    const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-b11-"));
    const app = await createApplication(home);
    const queryApp = await createQueryApplication(home);
    const mcp = createMcpServer({
      home,
      maintenance: true,
      sharedApplications: true,
      applicationFactory: async () => app,
      queryFactory: async () => queryApp,
    });
    const client = new Client({ name: "b11-test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await mcp.server.connect(serverTransport);
      await client.connect(clientTransport);

      // 300,000 CJK chars (< 786,432 chars, but 900,000 UTF-8 bytes > 786,432 bytes).
      const oversizedCjk = `@article{cn,title={${"文".repeat(300_000)}}}`;
      expect(oversizedCjk.length).toBeLessThan(786_432);
      expect(Buffer.byteLength(oversizedCjk, "utf8")).toBeGreaterThan(786_432);

      const rejected = await client.callTool({
        name: "import_bibliography",
        arguments: { format: "bibtex", content: oversizedCjk },
      });
      expect(rejected.isError).toBe(true);
      const failure = (
        rejected.structuredContent as {
          result: {
            failure: {
              code: string;
              fields?: { path: string; reason: string }[];
            };
          };
        }
      ).result.failure;
      expect(failure.code).toBe("invalid-request");
      expect(failure.fields).toEqual([
        expect.objectContaining({
          path: "$.content",
          reason: expect.stringContaining("786432 bytes"),
        }),
      ]);

      // Valid Chinese bibliography within 786,432 UTF-8 bytes succeeds.
      const validCjk =
        "@article{ok,title={中文书目容量测试},doi={10.5555/b11-cjk}}";
      const accepted = await client.callTool({
        name: "import_bibliography",
        arguments: { format: "bibtex", content: validCjk },
      });
      expect(accepted.isError).not.toBe(true);
    } finally {
      await client.close();
      await mcp.close();
      await queryApp.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
