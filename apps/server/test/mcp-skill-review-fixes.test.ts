import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLibrarySearchRequest } from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.js";
import { streamBibliographyExport } from "../src/entry/bibliography-export.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { readTaskQuery } from "../src/entry/task-read.js";
import {
  connectOfflineMcp,
  createOfflineApp,
  fixtureId as id,
  fixturePaper,
} from "./support/mcp-bugfix-harness.js";

const paper = (n: number) => fixturePaper(n, 300, "Review fix paper");

async function openOkMcp(home: string, maintenance = true) {
  const mcp = await connectOfflineMcp(home, maintenance);
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      const out = await mcp.call(name, args);
      expect(out.isError).not.toBe(true);
      return (out.structuredContent as { result: Record<string, unknown> })
        .result;
    },
    close: mcp.close,
  };
}

describe("Task 163 review fixes", () => {
  it("B13: filters deleted literature targets in SQL during pagination and keeps CLI jobs inspect unpaginated", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-r163-b13-"));
    const app = await createOfflineApp(home);
    try {
      for (const n of [1, 2, 3]) await app.database.putLiterature(paper(n));
      await executeMaintenance(app, "library-collect", {
        selector: {
          kind: "literatures",
          literature_ids: [id(1), id(2), id(3)],
        },
      });
      // Soft-delete paper 2 so it must be excluded from paginated targets in SQL.
      await executeMaintenance(app, "library-trash", {
        operation: "delete",
        selector: { kind: "literatures", literature_ids: [id(2)] },
      });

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
      for (const [ordinal, litId] of [id(1), id(2), id(3)].entries()) {
        await app.jobs!.putTarget({
          target_id: `t-${ordinal}`,
          job_id: jobId,
          ordinal,
          literature_id: litId,
          version_role: "published",
          stage: "completed",
          disposition: "completed",
          next_eligible_at: null,
        });
      }
      await app.jobs!.appendEvent({
        event_id: randomUUID(),
        job_id: jobId,
        sequence: 0,
        kind: "note",
        payload: { msg: "visible" },
        created_at: now,
      });
      await app.jobs!.updateJob(jobId, "completed", now);

      const mcp = await openOkMcp(home, false);
      try {
        // Page 1 (limit=1): returns only paper 1 and signals paper 3 follows.
        const page1 = await mcp.call("inspect_task", {
          job_id: jobId,
          target_limit: 1,
        });
        expect(
          (page1.targets as { literature_id: string }[]).map(
            (t) => t.literature_id,
          ),
        ).toEqual([id(1)]);
        expect(page1.targets_truncated).toBe(true);
        expect(page1.next_target_cursor).toBe(1);
        expect(page1.events).toEqual([]);
        expect(page1.events_truncated).toBe(true);

        // Page 2 (cursor=1, limit=1): skips deleted paper 2 in SQL and returns paper 3 as the last page.
        const page2 = await mcp.call("read_task", {
          job_id: jobId,
          target_cursor: page1.next_target_cursor,
          target_limit: 1,
        });
        expect(
          (page2.targets as { literature_id: string }[]).map(
            (t) => t.literature_id,
          ),
        ).toEqual([id(3)]);
        expect(page2.targets_truncated).toBe(false);
        expect(page2.next_target_cursor).toBeNull();

        // Deleting paper 3 too: page 1 with limit=1 must have targets_truncated=false and next_target_cursor=null.
        await executeMaintenance(app, "library-trash", {
          operation: "delete",
          selector: { kind: "literatures", literature_ids: [id(3)] },
        });
        const onlyOne = await mcp.call("inspect_task", {
          job_id: jobId,
          target_limit: 1,
        });
        expect(
          (onlyOne.targets as { literature_id: string }[]).map(
            (t) => t.literature_id,
          ),
        ).toEqual([id(1)]);
        expect(onlyOne.targets_truncated).toBe(false);
        expect(onlyOne.next_target_cursor).toBeNull();
      } finally {
        await mcp.close();
      }

      // CLI jobs inspect preserves full unpaginated output (events included, deleted targets filtered).
      const cli = await runCli(
        ["jobs", "inspect", "--request", "-", "--json"],
        {
          home,
          stdin: (async function* () {
            yield Buffer.from(JSON.stringify({ job_id: jobId }));
          })(),
        },
      );
      expect(cli.code).toBe(0);
      const cliResult = (
        cli.value as {
          result: {
            events: unknown[];
            targets: { literature_id: string }[];
            next_event_cursor?: unknown;
          };
        }
      ).result;
      expect(cliResult.events.length).toBeGreaterThan(0);
      expect(cliResult.targets.map((t) => t.literature_id)).toEqual([id(1)]);
      expect(cliResult.next_event_cursor).toBeUndefined();
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);

  it("B2: echoes collection_scope='collected' on query-based write and export receipts when query is {}", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-r163-b2-"));
    const app = await createOfflineApp(home);
    try {
      for (const n of [1, 2, 3]) await app.database.putLiterature(paper(n));
      while ((await app.database.refreshLibraryState()).more) {
        /* settle library counters */
      }
      await executeMaintenance(app, "library-collect", {
        selector: { kind: "literatures", literature_ids: [id(1)] },
      });

      const mcp = await openOkMcp(home, true);
      try {
        // 1. MCP create_task with query: {} echoes collection_scope: "collected".
        const task = await mcp.call("create_task", {
          request: {
            kind: "acquire-pdf",
            idempotency_key: "r163-create-task",
            selector: {
              kind: "query",
              query: {},
              sort: "title-asc",
              limit: 10,
            },
          },
        });
        expect(task.collection_scope).toBe("collected");

        // 2. MCP collect_literatures with query: {} targets only collected and echoes collection_scope: "collected".
        const collected = await mcp.call("collect_literatures", {
          selector: { kind: "query", query: {} },
        });
        expect(collected).toEqual({
          target_count: 1,
          newly_collected: 0,
          collection_scope: "collected",
        });

        // 3. MCP uncollect_literatures with query: {} removes only collected and echoes collection_scope: "collected".
        const uncollected = await mcp.call("uncollect_literatures", {
          selector: { kind: "query", query: {} },
        });
        expect(uncollected).toEqual({
          target_count: 1,
          removed: 1,
          folder_members_removed: 0,
          collection_scope: "collected",
        });

        // Re-collect paper 1 for snapshot, archive, form-drafts, and export checks.
        await executeMaintenance(app, "library-collect", {
          selector: { kind: "literatures", literature_ids: [id(1)] },
        });

        const empty = parseLibrarySearchRequest({ query: {} }).query;

        // 4. MCP snapshot_create with query: {} echoes collection_scope: "collected" and excludes only collected paper 1.
        const snap = await mcp.call("snapshot_create", {
          name: "r163-snap",
          kind: "query",
          query: empty,
        });
        expect(snap.collection_scope).toBe("collected");
        expect(snap.excluded_count).toBe(1);

        // 5. MCP archive_manage build with query: {} echoes collection_scope: "collected".
        const archived = await mcp.call("archive_manage", {
          operation: "build",
          request: {
            schema_version: 2,
            selector: { kind: "query", query: empty },
            mode: "full",
            from_step: null,
            idempotency_key: "r163-archive",
          },
        });
        expect(archived.collection_scope).toBe("collected");

        // 6. MCP form_drafts_preview and form_drafts with query: {} echo collection_scope: "collected".
        const draftPreview = await mcp.call("form_drafts_preview", {
          selector: { kind: "query", query: {}, sort: "title-asc", limit: 10 },
          include_older_method: false,
        });
        expect(draftPreview.collection_scope).toBe("collected");
        const draftJob = await mcp.call("form_drafts", {
          idempotency_key: "r163-drafts",
          selector: { kind: "query", query: {}, sort: "title-asc", limit: 10 },
          include_older_method: false,
        });
        expect(draftJob.collection_scope).toBe("collected");

        // 7. Bibliography query export defaults to collected (1 paper) and echoes collection_scope: "collected".
        const summary = await streamBibliographyExport(
          app.library,
          { kind: "query", query: empty },
          "bibtex",
          () => undefined,
          { collectIds: true },
        );
        expect(summary.collection_scope).toBe("collected");
        expect(summary.exported_count).toBe(1);
        expect(summary.selected_literature_ids).toEqual([id(1)]);
      } finally {
        await mcp.close();
      }
    } finally {
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);

  it("readTaskQuery falls back to taskRead when tasks reader is absent", async () => {
    const fallback = await readTaskQuery(
      {
        taskRead: async (jobId: string) => ({ job_id: jobId, via: "taskRead" }),
      } as never,
      "task-detail",
      { job_id: "job-fallback" },
    );
    expect(fallback).toEqual({ job_id: "job-fallback", via: "taskRead" });
  });
});
