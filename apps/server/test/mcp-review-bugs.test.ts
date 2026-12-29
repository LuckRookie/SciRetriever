import { executeQuery } from "../src/entry/query-operations.js";
import {
  EXTRACTION_MAINTENANCE_TOOLS,
  EXTRACTION_QUERY_TOOLS,
} from "../src/mcp/extraction/tools.js";
import { agentTools } from "../src/mcp/agent-tools.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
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
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { withActivity } from "../src/logging/activity.js";
import { createMcpServer } from "../src/mcp/server.js";

/** Those that may take something away, and those that go out or use a model. */
const DESTRUCTIVE = [
  ...["annotate", "folders", "organize", "jobs"],
  ...["cancel_extraction", "cleanup_extractions"],
];
const OPEN_WORLD = ["add", "get", "discover", "process", "jobs"];
const READ_ONLY = [
  ...["status", "find", "read", "check_quote", "look", "export", "tags"],
  ...["manuscript", "prepare_extraction", "read_extraction"],
  ...["read_extraction_receipt", "form_drafts_preview"],
  ...["document_read", "document_inspect"],
];

describe("MCP and task review bug regressions (Task 25)", () => {
  it("tells clients of every tool whether it reads, takes away or goes out", () => {
    const here = {} as never,
      all = [
        ...agentTools({ sharedView: here, writing: here }).map((t) => t.tool),
        ...EXTRACTION_QUERY_TOOLS,
        ...EXTRACTION_MAINTENANCE_TOOLS,
      ],
      those = (says: (t: Tool) => boolean | undefined) =>
        all
          .filter(says)
          .map((t) => t.name)
          .sort();
    expect(those((t) => t.annotations!.readOnlyHint)).toEqual(
      [...READ_ONLY].sort(),
    );
    expect(those((t) => t.annotations!.destructiveHint)).toEqual(
      [...DESTRUCTIVE].sort(),
    );
    expect(those((t) => t.annotations!.openWorldHint)).toEqual(
      [...OPEN_WORLD].sort(),
    );
    for (const { name, annotations } of all) {
      expect(annotations!.readOnlyHint, name).toBeTypeOf("boolean");
      expect(annotations!.openWorldHint, name).toBeTypeOf("boolean");
      expect("destructiveHint" in annotations!, name).toBe(
        !annotations!.readOnlyHint,
      );
    }
  });

  it("names the field that is wrong without echoing secrets, and separates document_read input errors from document-invalid", async () => {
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
      // U-1: what is wrong is named; what was written is not repeated.
      const secret = "SECRET-VALUE-DO-NOT-ECHO-9981";
      const failure = async (name: string, args: Record<string, unknown>) => {
        const reply = await client.callTool({ name, arguments: args });
        expect(reply.isError).toBe(true);
        expect(JSON.stringify(reply)).not.toContain(secret);
        return (
          reply.structuredContent as {
            result: {
              failure: {
                code: string;
                message: string;
                fields: { path: string; reason: string }[];
              };
            };
          }
        ).result.failure;
      };
      const schema = await failure("read_extraction", {
        operation_id: 7,
        secret,
      });
      expect(schema.code).toBe("invalid-request");
      expect(schema.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "operation_id" }),
          expect.objectContaining({ path: "secret", reason: "unknown field" }),
        ]),
      );
      expect(schema.message).toContain("Invalid tool arguments");

      // C-5: a request that lacks fields is not a damaged document.
      const outline = await failure("document_read", {
        operation: "outline",
        request: { document_version_id: randomUUID() },
      });
      expect(outline.code).toBe("invalid-contract");
      expect(outline.fields).toEqual(
        expect.arrayContaining([
          { path: "request.limit", reason: "missing required field" },
          { path: "request.cursor", reason: "missing required field" },
        ]),
      );
      expect(outline.message).toContain("Request contract validation");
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

  it("B04: paginates the export of all notes within its byte budget even when one paper holds >4 MiB of legal notes", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-mcp-b04-"));
    const app = await createApplication(home);
    const queryApp = await createQueryApplication(home);
    try {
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
        const payload = (await executeQuery(queryApp, "notes", {
          operation: "export-all",
          request: { cursor, limit: 1 },
        })) as {
          literatures: {
            literature_id: string;
            notes: { note_id: string; body: string }[];
            attachments: unknown[];
          }[];
          next_cursor: string | null;
        };
        pages++;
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
      await queryApp.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
