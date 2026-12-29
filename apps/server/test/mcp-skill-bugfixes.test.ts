import { readTaskQuery } from "../src/entry/task-read.js";
import {
  executeQuery,
  type QueryOperation,
} from "../src/entry/query-operations.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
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
import { importHttpRoutes } from "../src/workbench/import-http.js";
import {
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

      const q = await createQueryApplication(home);
      try {
        const res = (name: QueryOperation, args: Record<string, unknown>) =>
          executeQuery(q, name, args) as Promise<Record<string, unknown>>;

        // What is asked of the collected echoes it; the preview goes by it unless told.
        const counts = await res("library-counts", {
          query: { collection_scope: "collected" },
        });
        expect(counts).toMatchObject({
          collection_scope: "collected",
          total: 1,
        });

        const exact = await res("library-exact-count", {
          kind: "counts",
          query: { collection_scope: "collected" },
        });
        expect(exact.counts).toMatchObject({
          collection_scope: "collected",
          total: 1,
        });

        const facets = await res("library-facets", { query: {}, limit: 10 });
        expect(facets).toMatchObject({
          collection_scope: "collected",
          total: 1,
        });

        const preview = await res("acquire-pdf-preview", {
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
        const allCounts = await res("library-counts", {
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

        // Query-based task creation defaults to collected (only id(1)) and echoes scope.
        const { job_id } = (await executeMaintenance(app, "task-create", {
          kind: "acquire-pdf",
          idempotency_key: "b2-scope-check",
          selector: {
            kind: "query",
            query: {},
            sort: "title-asc",
            limit: 10,
          },
        })) as { job_id: string };
        const taskRead = (await readTaskQuery(q, { job_id })) as {
          scope: unknown;
          targets: unknown[];
        };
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
        await q.close();
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);

  it("B4: reports missing/unexpected fields on exactRecord contracts", async () => {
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
      const q = await createQueryApplication(home);
      try {
        // The operation behind the search reports them the same way.
        const failure = (request: object) =>
          Promise.resolve()
            .then(() => executeQuery(q, "context", request))
            .then(
              () => null,
              (error: ContractValidationError) => error,
            );
        const missing = await failure({ query: "test", unknown_field: true });
        expect(missing).toBeInstanceOf(ContractValidationError);
        expect(missing!.fields).toEqual([
          { path: "unknown_field", reason: "unexpected field" },
        ]);
        const blank = await failure({
          query: "   ",
          scope: { kind: "library" },
          kinds: ["document"],
          versions: { kind: "default" },
          budget: { max_items: 5, max_bytes: 4096, token_limit: null },
          continuation: null,
        });
        expect(blank).toBeInstanceOf(ContractValidationError);
        expect(blank!.fields).toEqual([
          { path: "query", reason: "min 1 chars" },
        ]);
      } finally {
        await q.close();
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

  it("B13: paginates events and targets when a task is read in parts", async () => {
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

      const q = await createQueryApplication(home);
      try {
        const read = (more: object) =>
          readTaskQuery(q, {
            job_id: jobId,
            ...more,
          }) as Promise<unknown> as Promise<{
            events: { sequence: number }[];
            events_truncated: boolean;
            next_event_cursor: number | null;
            targets: { ordinal: number }[];
            targets_truncated: boolean;
            next_target_cursor: number | null;
          }>;
        const inspect0 = await read({});
        // Default omits events, flags truncation, and provides next_event_cursor.
        expect(inspect0.events).toEqual([]);
        expect(inspect0.events_truncated).toBe(true);
        expect(inspect0.next_event_cursor).toBe(0);
        expect(inspect0.targets.length).toBe(5);
        expect(inspect0.targets_truncated).toBe(false);
        expect(inspect0.next_target_cursor).toBeNull();

        // Paginate events 2 at a time via event_cursor & event_limit.
        const seenSeqs: number[] = [];
        let evCursor: number | null = inspect0.next_event_cursor;
        while (evCursor !== null) {
          const page = await read({ event_cursor: evCursor, event_limit: 2 });
          seenSeqs.push(...page.events.map((e) => e.sequence));
          evCursor = page.next_event_cursor;
        }
        expect(seenSeqs).toEqual([0, 1, 2, 3, 4]);

        // Paginate targets 2 at a time via target_cursor & target_limit.
        const seenOrdinals: number[] = [];
        let tCursor: number | null = 0;
        while (tCursor !== null) {
          const page = await read({ target_cursor: tCursor, target_limit: 2 });
          seenOrdinals.push(...page.targets.map((t) => t.ordinal));
          tCursor = page.next_target_cursor;
        }
        expect(seenOrdinals).toEqual([0, 1, 2, 3, 4]);
      } finally {
        await q.close();
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);

  it("B3/B6/B7: aligns the intake HTTP instructions with current behavior", async () => {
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
