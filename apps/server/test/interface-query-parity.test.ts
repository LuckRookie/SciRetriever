import { processorFixture } from "./processor-fixture.js";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/mcp/server.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { queryProcessors } from "../src/entry/processor-operations.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";
import { LIBRARY_MEMBER_SCORE_BUDGET } from "../src/storage/sqlite/library-search-rank.js";

describe("shared Web and MCP query operations", () => {
  it("returns the same filtered library, fixed document and knowledge through Web and MCP without querying external services", async () => {
    const env = await processorFixture();
    const query = await createQueryApplication(env.home);
    const web = await startQueryOnlyHttp({ application: query });
    const maintenance = vi.fn(async () => env.app);
    const mcp = createMcpServer({
      queryFactory: () => createQueryApplication(env.home),
      applicationFactory: maintenance,
    });
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "parity-test", version: "1" });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    const machine = async (name: string, request: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: request });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      return (reply.structuredContent as { result: unknown }).result;
    };
    const http = async (
      operation: string,
      request: unknown,
      key = "result",
    ) => {
      const response = await fetch(web.origin + "/api/v1/query/" + operation, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol_version: 1,
          request,
          ...(operation === "processors" ? { operation: "read" } : {}),
        }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as Record<string, unknown>)[key];
    };
    try {
      const literature_id = env.parseRequest.literature_id;
      const search = {
        query: {
          identifiers: [
            { namespace: "doi", value: "10.5555/synthetic-browser-loop" },
          ],
        },
        sort: "title-asc",
        limit: 1,
        cursor: null,
      };
      // Use the actual fixture identity, including non-text filtering and sorting.
      search.query.identifiers = (
        await env.app.library.detail(literature_id)
      ).literature.metadata.identifiers.map((i) => ({
        namespace: i.namespace,
        value: i.value,
      }));
      const expected = await http("search", search, "page");
      expect(expected).toMatchObject({
        total_count: 1,
        items: [{ literature: { literature_id } }],
      });
      expect(await machine("search_library", search)).toEqual(expected);
      const terms = Array.from({ length: 80 }, (_, n) => `budgetword${n}`);
      {
        using db = new DatabaseSync(join(env.home, "catalog.sqlite"));
        db.prepare(
          "INSERT OR IGNORE INTO library_collected(literature_id,intake_at) VALUES(?,NULL)",
        ).run(literature_id);
        db.prepare(
          "UPDATE literature_search_fts SET content_body=? WHERE literature_id=?",
        ).run(
          terms.join(" ") +
            " filler".repeat(
              Math.ceil(LIBRARY_MEMBER_SCORE_BUDGET / terms.length),
            ),
          literature_id,
        );
      }
      const budgeted = {
        query: { collection_scope: "collected", text: terms.join(" ") },
        sort: "relevance",
        limit: 10,
      };
      const partial = await http("search", budgeted, "page");
      expect(partial).toMatchObject({
        total_count: 1,
        relevance_scored_count: 0,
        items: [{ literature: { literature_id } }],
        next_cursor: null,
      });
      expect(await machine("search_library", budgeted)).toEqual(partial);
      const miss = {
        ...search,
        query: { title: "nonexistent synthetic title" },
      };
      expect(await machine("search_library", miss)).toMatchObject({
        total_count: 0,
      });
      expect(env.parseCalls).toBe(0);
      expect(env.modelCalls).toBe(0);
      await env.build(env.parseRequest);
      const source = {
        literature_id,
        asset_id: env.asset.asset_id,
        asset_sha256: env.asset.sha256,
      };
      const document = await http("document-default", source);
      expect(
        await machine("document_inspect", {
          operation: "default",
          request: source,
        }),
      ).toEqual(document);
      const prepared = await executeQuery(query, "analysis-inputs", {
        literature_ids: [literature_id],
      });
      expect(
        await machine("prepare_analysis_inputs", {
          literature_ids: [literature_id],
        }),
      ).toEqual(prepared);
      const job = await env.app.processors!.submit({
        schema_version: 1,
        idempotency_key: "parity-summary",
        name: "Parity summary",
        processor: { id: "summary", version: "2" },
        spec: { purpose: "overview", question: null },
        inputs: [{ kind: "literature", literature_id }],
      });
      await env.app.processingTasks!.run(job.job_id);
      const state = await env.app.processingTasks!.read(job.job_id);
      expect(state.failures).toEqual([]);
      const result_id = (state.results[0] as { result: { result_id: string } })
        .result.result_id;
      const before = { parse: env.parseCalls, model: env.modelCalls };
      const selection = { result_id };
      const saved = await http("processors", selection);
      expect(saved).toMatchObject({ ref: { result_id } });
      expect(
        await machine("processor_query", {
          action: "read",
          request: selection,
        }),
      ).toEqual(saved);
      expect(maintenance).not.toHaveBeenCalled();
      expect(env.parseCalls).toBe(before.parse);
      expect(env.modelCalls).toBe(before.model);
    } finally {
      await client.close();
      await mcp.close();
      await web.close();
      await query.close();
      await env.close();
    }
  }, 30000);
  it("rejects unknown fields and operations, respects cancellation, and never opens a missing library for read-only calls", async () => {
    const env = await coreProcessingFixture();
    const query = await createQueryApplication(env.home);
    const missing = join(env.home, "uninitialized");
    const mcp = createMcpServer({ home: missing });
    const [s, c] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "parity-errors", version: "1" });
    await mcp.connect(s);
    await client.connect(c);
    try {
      await expect(
        queryProcessors(query, "read", {
          result_id: env.asset.asset_id,
          sql: "forbidden",
        }),
      ).rejects.toThrow();
      const badOp = await client.callTool({
        name: "document_inspect",
        arguments: { operation: "sql", request: {} },
      });
      expect(badOp.isError).toBe(true);
      await expect(
        queryProcessors(
          query,
          "read",
          { result_id: env.parseRequest.literature_id },
          AbortSignal.abort(),
        ),
      ).rejects.toMatchObject({ code: "processor-cancelled" });
      const status = await client.callTool({ name: "status", arguments: {} });
      expect(status.isError).not.toBe(true);
      expect(status.structuredContent).toMatchObject({
        result: { status: "not-initialized" },
      });
      await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await client.close();
      await mcp.close();
      await query.close();
      await env.close();
    }
  });
});
