import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContractValidationError,
  parseKnowledgeContextRequest,
  parseLibrarySearchRequest,
  parseMaterialContextRequest,
} from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { activityContext, withActivity } from "../src/logging/activity.js";
import {
  MAINTENANCE_TOOLS,
  QUERY_TOOLS,
  SHARED_VIEW_TOOLS,
} from "../src/mcp/tools.js";
import { validationFailureMessage } from "../src/mcp/task-read-schema.js";
import { importHttpRoutes } from "../src/workbench/import-http.js";
import {
  connectOfflineMcp,
  createOfflineApp,
  fixtureId as id,
  fixturePaper,
} from "./support/mcp-bugfix-harness.js";

const paper = (n: number) => fixturePaper(n, 200, "Scope paper", [`kw-${n}`]);

describe("Task 163 MCP & skill verified bugfixes", () => {
  it("B2: aligns collection_scope defaults across counts, facets, preview and query writes, and echoes effective scope", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-b2-"));
    const app = await createOfflineApp(home);
    try {
      for (const n of [1, 2, 3]) await app.database.putLiterature(paper(n));
      while ((await app.database.refreshLibraryState()).more) {
        /* settle library counters */
      }
      await executeMaintenance(app, "library-collect", {
        selector: { kind: "literatures", literature_ids: [id(1)] },
      });

      const mcp = await connectOfflineMcp(home, true);
      try {
        const res = async (name: string, args: Record<string, unknown>) => {
          const out = await mcp.call(name, args);
          expect(out.isError).not.toBe(true);
          return (out.structuredContent as { result: Record<string, unknown> })
            .result;
        };

        // Unfiltered MCP counts/facets/exact-count/preview default to collected and echo it.
        const counts = await res("library_counts", { query: {} });
        expect(counts).toMatchObject({
          collection_scope: "collected",
          total: 1,
        });

        const exact = await res("library_exact_count", {
          kind: "counts",
          query: {},
        });
        expect(exact.counts).toMatchObject({
          collection_scope: "collected",
          total: 1,
        });

        const facets = await res("library_facets", { query: {}, limit: 10 });
        expect(facets).toMatchObject({
          collection_scope: "collected",
          total: 1,
        });

        const preview = await res("acquire_pdf_preview", {
          selector: {
            kind: "query",
            query: {},
            sort: "title-asc",
            limit: 10,
          },
        });
        expect(preview).toMatchObject({
          collection_scope: "collected",
          matched: 1,
          process: 1,
        });

        // Explicit collection_scope="all" still counts all 3 and echoes "all".
        const allCounts = await res("library_counts", {
          query: { collection_scope: "all" },
        });
        expect(allCounts).toMatchObject({
          collection_scope: "all",
          total: 3,
          collection_counts: { collected: 1, discovered_only: 2 },
        });

        // Raw/Web library.counts({}) retains collection_counts for Web sidebar compatibility.
        const rawCounts = await app.library.counts({});
        expect(rawCounts).toMatchObject({
          collection_scope: "all",
          total: 3,
          collection_counts: { collected: 1, discovered_only: 2 },
        });

        // Query-based task creation via MCP defaults to collected (only id(1)) and echoes scope.
        const created = await res("create_task", {
          request: {
            kind: "acquire-pdf",
            idempotency_key: "b2-scope-check",
            selector: {
              kind: "query",
              query: {},
              sort: "title-asc",
              limit: 10,
            },
          },
        });
        const taskRead = await res("inspect_task", {
          job_id: String((created as { job_id: string }).job_id),
        });
        expect(taskRead.scope).toMatchObject({
          counts: { collection_scope: "collected", matched: 1, process: 1 },
        });
        expect(taskRead.targets).toHaveLength(1);

        // Query-based selection search and forEachSelectionPage select ONLY collected paper (id(1)), leaving 2 candidates untouched.
        const selectedPage = await app.library.search(
          { query: {} },
          undefined,
          "selection",
        );
        expect(selectedPage.total_count).toBe(1);
        expect(
          selectedPage.items.map((item) => item.literature.literature_id),
        ).toEqual([id(1)]);
        const streamed: string[] = [];
        await app.library.forEachSelectionPage(
          parseLibrarySearchRequest({ query: {} }).query,
          (items) => {
            streamed.push(
              ...items.map((item) => item.literature.literature_id),
            );
          },
        );
        expect(streamed).toEqual([id(1)]);
      } finally {
        await mcp.close();
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);

  it("B4: reports missing/unexpected fields on exactRecord contracts and avoids misleading empty-fields message", async () => {
    // Since 4b6707a3 (01-product-interface.md), only `query` is required on
    // search_context requests; scope/kinds/versions/budget/continuation default.
    let materialExtraError: unknown;
    try {
      parseMaterialContextRequest({ query: "test", extra_bad: 1 });
    } catch (err) {
      materialExtraError = err;
    }
    expect(materialExtraError).toBeInstanceOf(ContractValidationError);
    expect((materialExtraError as ContractValidationError).fields).toEqual([
      { path: "extra_bad", reason: "unexpected field" },
    ]);

    let materialMissingError: unknown;
    try {
      parseMaterialContextRequest({ extra_bad: 1 });
    } catch (err) {
      materialMissingError = err;
    }
    expect(materialMissingError).toBeInstanceOf(ContractValidationError);
    expect((materialMissingError as ContractValidationError).fields).toEqual(
      expect.arrayContaining([
        { path: "query", reason: "missing required field" },
        { path: "extra_bad", reason: "unexpected field" },
      ]),
    );

    expect(
      parseKnowledgeContextRequest({ schema_version: 3, query: "test" }),
    ).toEqual({
      schema_version: 3,
      query: "test",
      scope: { kind: "library", collection_scope: "collected" },
      kinds: ["document", "metadata", "knowledge"],
      versions: { kind: "default" },
      budget: { max_items: 20, max_bytes: 32768, token_limit: null },
      continuation: null,
    });

    let knowledgeMissingError: unknown;
    try {
      parseKnowledgeContextRequest({ schema_version: 3 });
    } catch (err) {
      knowledgeMissingError = err;
    }
    expect(knowledgeMissingError).toBeInstanceOf(ContractValidationError);
    expect((knowledgeMissingError as ContractValidationError).fields).toEqual([
      { path: "query", reason: "missing required field" },
    ]);

    const home = await mkdtemp(join(tmpdir(), "sciretriever-b4-"));
    const app = await createOfflineApp(home);
    try {
      const mcp = await connectOfflineMcp(home, false);
      try {
        // Missing/unexpected keys populate data.fields and message names them.
        const missingRes = await mcp.call("search_context", {
          kind: "material",
          request: { query: "test", unknown_field: true },
        });
        expect(missingRes.isError).toBe(true);
        const missingErr = (
          missingRes.structuredContent as {
            result: {
              failure: {
                code: string;
                message: string;
                fields?: { path: string; reason: string }[];
              };
            };
          }
        ).result.failure;
        expect(missingErr.code).toBe("invalid-contract");
        expect(missingErr.fields?.length).toBeGreaterThan(0);
        expect(missingErr.message).toContain("Fix the reported fields");

        // Since 4b6707a3 (and DSL migration ae3c01e8), blank query also reports its field path.
        const blankQueryRes = await mcp.call("search_context", {
          kind: "material",
          request: {
            query: "   ",
            scope: { kind: "library" },
            kinds: ["document"],
            versions: { kind: "default" },
            budget: { max_items: 5, max_bytes: 4096, token_limit: null },
            continuation: null,
          },
        });
        expect(blankQueryRes.isError).toBe(true);
        const blankErr = (
          blankQueryRes.structuredContent as {
            result: {
              failure: {
                code: string;
                message: string;
                fields?: { path: string; reason: string }[];
              };
            };
          }
        ).result.failure;
        expect(blankErr.code).toBe("invalid-contract");
        expect(blankErr.fields).toEqual([
          { path: "request.query", reason: "min 1 chars" },
        ]);
        expect(blankErr.message).toContain("Fix the reported fields");

        // Value-level contract failure with empty fields does NOT falsely claim "Fix the reported fields".
        expect(validationFailureMessage(false, "")).not.toContain(
          "Fix the reported fields",
        );
      } finally {
        await mcp.close();
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);

  it("B5: preserves account: actor identity in importHttpRoutes handleKey", async () => {
    const seenActors: string[] = [];
    const routes = importHttpRoutes({
      list: async () => {
        seenActors.push(activityContext().actor);
        return { items: [], next_cursor: null };
      },
    } as never);
    const listRoute = routes.find(
      (r) => r.path === "/api/v1/intake/batches/list",
    )!;
    expect(listRoute.handleKey).toBeTypeOf("function");

    const invoke = async () => {
      const req = Object.assign(
        Readable.from([
          Buffer.from(JSON.stringify({ protocol_version: 1, request: {} })),
        ]),
        {
          headers: {
            "content-type": "application/json",
            "x-sciretriever-protocol-version": "1",
          },
        },
      ) as unknown as IncomingMessage;
      let status = 0;
      const res = {
        destroyed: false,
        writeHead: (code: number) => {
          status = code;
        },
        end: () => undefined,
      } as unknown as ServerResponse;
      await listRoute.handleKey!(req, res, {}, "read");
      return status;
    };

    expect(
      await withActivity({ actor: "account:acct-1/agent:codex" }, invoke),
    ).toBe(200);
    expect(await invoke()).toBe(200);
    expect(seenActors).toEqual(["account:acct-1/agent:codex", "web-key"]);
  });

  it("B13: paginates events and targets on inspect_task and makes read_task an identical alias", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-b13-"));
    const app = await createOfflineApp(home);
    try {
      const jobId = `job-${randomUUID()}`;
      const now = new Date().toISOString();
      await app.jobs!.createJob({
        job_id: jobId,
        target_kind: "literature",
        idempotency_key: jobId,
        selector: { kind: "test" },
        policy_version: "v1",
        policy: {},
        created_at: now,
      });
      for (let i = 0; i < 5; i++) {
        await app.jobs!.putTarget({
          target_id: `t-${i}`,
          job_id: jobId,
          ordinal: i,
          literature_id: null,
          version_role: "published",
          stage: "completed",
          disposition: "completed",
          next_eligible_at: null,
        });
      }
      for (let s = 0; s < 5; s++) {
        await app.jobs!.appendEvent({
          event_id: randomUUID(),
          job_id: jobId,
          sequence: s,
          kind: "note",
          payload: { index: s },
          created_at: now,
        });
      }

      const mcp = await connectOfflineMcp(home, false);
      try {
        const inspect0 = (
          (await mcp.call("inspect_task", { job_id: jobId }))
            .structuredContent as { result: Record<string, unknown> }
        ).result;
        const read0 = (
          (await mcp.call("read_task", { job_id: jobId }))
            .structuredContent as { result: Record<string, unknown> }
        ).result;
        expect(read0).toEqual(inspect0);
        // Default omits events, flags truncation, and provides next_event_cursor.
        expect(inspect0.events).toEqual([]);
        expect(inspect0.events_truncated).toBe(true);
        expect(inspect0.next_event_cursor).toBe(0);
        expect((inspect0.targets as unknown[]).length).toBe(5);
        expect(inspect0.targets_truncated).toBe(false);
        expect(inspect0.next_target_cursor).toBeNull();

        // Paginate events 2 at a time via event_cursor & event_limit.
        const seenSeqs: number[] = [];
        let evCursor: number | null = inspect0.next_event_cursor as number;
        while (evCursor !== null) {
          const evCall = await mcp.call("inspect_task", {
            job_id: jobId,
            event_cursor: evCursor,
            event_limit: 2,
          });
          const page = (
            evCall.structuredContent as {
              result: {
                events: { sequence: number }[];
                events_truncated: boolean;
                next_event_cursor: number | null;
              };
            }
          ).result;
          seenSeqs.push(...page.events.map((e) => e.sequence));
          evCursor = page.next_event_cursor;
        }
        expect(seenSeqs).toEqual([0, 1, 2, 3, 4]);

        // Paginate targets 2 at a time via target_cursor & target_limit.
        const seenOrdinals: number[] = [];
        let tCursor: number | null = 0;
        while (tCursor !== null) {
          const tCall = await mcp.call("read_task", {
            job_id: jobId,
            target_cursor: tCursor,
            target_limit: 2,
          });
          const page = (
            tCall.structuredContent as {
              result: {
                targets: { ordinal: number }[];
                targets_truncated: boolean;
                next_target_cursor: number | null;
              };
            }
          ).result;
          seenOrdinals.push(...page.targets.map((t) => t.ordinal));
          tCursor = page.next_target_cursor;
        }
        expect(seenOrdinals).toEqual([0, 1, 2, 3, 4]);
      } finally {
        await mcp.close();
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);

  it("B3/B6/B7/B9/B15: aligns MCP tool descriptions and intake HTTP instructions with current behavior", async () => {
    const allTools = [
      ...QUERY_TOOLS,
      ...MAINTENANCE_TOOLS,
      ...SHARED_VIEW_TOOLS,
    ];
    const desc = (name: string) =>
      allTools.find((t) => t.name === name)?.description ?? "";

    // B3: recognize_literatures documents model fallback, not "no model".
    expect(desc("recognize_literatures")).not.toMatch(/no model/i);
    expect(desc("recognize_literatures")).toMatch(/analysis model/i);

    // B6: supplement_pdf_upload documents attached, not conflict.
    expect(desc("supplement_pdf_upload")).toContain("attached");
    expect(desc("supplement_pdf_upload")).not.toContain("intake-file-conflict");

    // B9: read_artifact_chunk only documents primary-pdf; shared_view_query notes timestamp write.
    expect(desc("read_artifact_chunk")).not.toMatch(/Markdown/i);
    expect(desc("shared_view_query")).toMatch(/timestamp/i);

    // B13: read_task explicitly says it is an alias of inspect_task.
    expect(desc("read_task")).toMatch(/Alias of inspect_task/i);

    // B15: 1-based vs 0-based page conversion documented on both sides.
    expect(desc("proofread_page")).toContain(
      "proofread_page = shared_view_page - 1",
    );
    expect(desc("shared_view_query")).toContain(
      "proofread_page = shared_view_page - 1",
    );
    expect(desc("shared_view_show")).toContain(
      "proofread_page = shared_view_page - 1",
    );

    // B3/B6/B7: intake HTTP instructions via GET /api/v1/intake/instructions.
    const routes = importHttpRoutes({ formats: () => ["records"] } as never);
    const instrRoute = routes.find(
      (r) => r.path === "/api/v1/intake/instructions",
    )!;
    let body = "";
    const res = {
      destroyed: false,
      writeHead: () => undefined,
      end: (chunk?: string) => {
        body = chunk ?? "";
      },
    } as unknown as ServerResponse;
    await instrRoute.handleKey!(
      { headers: {} } as IncomingMessage,
      res,
      {},
      "read",
    );
    const parsed = JSON.parse(body) as { result: { semantics: string[] } };
    const instructions = parsed.result.semantics.join("\n");
    expect(instructions).not.toContain("Recognition never calls a model");
    expect(instructions).not.toContain("writes batch work state only");
    expect(instructions).not.toContain("different sha256 as conflict");
    expect(instructions).toContain("different sha256 as attached");
  });
});
