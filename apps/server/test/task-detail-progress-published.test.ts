import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseTaskProgress } from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { startProductionWorkbench } from "../src/bootstrap/workbench.js";
import { ARCHIVE_LANE1_PUBLISHED_EVENT } from "../src/application/jobs/processing.js";
import { runCli } from "../src/cli/main.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

beforeEach(() =>
  vi.stubEnv("SCIRETRIEVER_WEB_PASSWORD", WORKBENCH_TEST_PASSWORD),
);
afterEach(() => vi.unstubAllEnvs());

describe("task detail progress.published parity", () => {
  it("returns the same progress.published as task lists over HTTP, MCP and CLI", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-task-published-"));
    const server = await startProductionWorkbench({
      home,
      access: workbenchTestAccess,
      assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
      applicationOptions: {
        indexRefreshIntervalMs: null,
        browserHost: () => null,
      },
    });
    const host = createMcpServer({
      home,
      workbenchUrl: server.origin,
      queryFactory: () => createQueryApplication(home),
    });
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "task-published-parity", version: "1" });
    try {
      await host.connect(serverTransport);
      await client.connect(clientTransport);

      const auth = await workbenchLogin(server.origin);
      const index = await fetch(server.origin, { headers: { Cookie: auth } });
      const cookie =
        auth +
        "; " +
        index.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
      const granted = await fetch(server.origin + "/api/clients", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: server.origin,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(granted.status).toBe(201);
      const { client_id, csrf } = (await granted.json()) as {
        client_id: string;
        csrf: string;
      };

      const httpGet = async (path: string) => {
        const sep = path.includes("?") ? "&" : "?";
        const res = await fetch(
          `${server.origin}${path}${sep}client_id=${encodeURIComponent(client_id)}`,
          {
            headers: {
              Cookie: cookie,
              Origin: server.origin,
              "X-Workbench-Csrf": csrf,
            },
          },
        );
        expect(res.status).toBe(200);
        return (await res.json()) as Record<string, unknown>;
      };

      const mcpCall = async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: args });
        expect(res.isError, JSON.stringify(res)).not.toBe(true);
        return (res.structuredContent as { result: Record<string, unknown> })
          .result;
      };

      const cliInspect = async (jobId: string) => {
        const res = await runCli(
          ["jobs", "inspect", "--request", "-", "--json"],
          {
            home,
            stdin: (async function* () {
              yield Buffer.from(JSON.stringify({ job_id: jobId }));
            })(),
          },
        );
        expect(res.code).toBe(0);
        return (res.value as { result: Record<string, unknown> }).result;
      };

      const jobs = server.application.jobs!;
      const now = "2026-12-08T12:00:00.000Z";
      const paperIds = [0, 1, 2, 3].map(() => randomUUID());

      // Seed a multi-paper archive build job: 4 targets, 1 completed, 2 lane-1 published (still in lane 2), 1 pending.
      const archiveJobId = `processing-archive-${randomUUID().slice(0, 8)}`;
      const archiveSelector = {
        schema_version: 3,
        request: {
          schema_version: 1,
          idempotency_key: archiveJobId,
          operations: paperIds.map((literature_id) => ({
            operation: "build-archive",
            request: {
              schema_version: 2,
              literature_id,
              mode: "full",
              from_step: null,
            },
          })),
        },
      };
      await jobs.createJob({
        job_id: archiveJobId,
        target_kind: "selector",
        selector: archiveSelector,
        policy_version: "processing-v1",
        idempotency_key: archiveJobId,
        created_at: now,
        policy: {
          max_retries: 0,
          max_attempts: 4,
          max_network_bytes: 1024,
          max_model_calls: 0,
        },
        targets: [
          {
            target_id: `${archiveJobId}:0`,
            job_id: archiveJobId,
            ordinal: 0,
            literature_id: null,
            version_role: null,
            stage: "completed",
            disposition: "completed",
            next_eligible_at: null,
          },
          {
            target_id: `${archiveJobId}:1`,
            job_id: archiveJobId,
            ordinal: 1,
            literature_id: null,
            version_role: null,
            stage: "analysis",
            disposition: "pending",
            next_eligible_at: null,
          },
          {
            target_id: `${archiveJobId}:2`,
            job_id: archiveJobId,
            ordinal: 2,
            literature_id: null,
            version_role: null,
            stage: "analysis",
            disposition: "pending",
            next_eligible_at: null,
          },
          {
            target_id: `${archiveJobId}:3`,
            job_id: archiveJobId,
            ordinal: 3,
            literature_id: null,
            version_role: null,
            stage: "queued",
            disposition: "pending",
            next_eligible_at: null,
          },
        ],
      });
      await jobs.updateJob(archiveJobId, "running");
      for (const ordinal of [1, 2]) {
        await jobs.appendEvent({
          event_id: `${archiveJobId}:${ordinal}:${ARCHIVE_LANE1_PUBLISHED_EVENT}`,
          job_id: archiveJobId,
          sequence: -1,
          kind: ARCHIVE_LANE1_PUBLISHED_EVENT,
          payload: { target_id: `${archiveJobId}:${ordinal}` },
          created_at: now,
        });
      }

      // Seed a translate-only archive job: must omit progress.published in both list and detail.
      const translateJobId = `processing-translate-${randomUUID().slice(0, 8)}`;
      await jobs.createJob({
        job_id: translateJobId,
        target_kind: "selector",
        selector: {
          schema_version: 3,
          request: {
            schema_version: 1,
            idempotency_key: translateJobId,
            operations: [
              {
                operation: "build-archive",
                request: {
                  schema_version: 2,
                  literature_id: paperIds[0]!,
                  mode: "full",
                  from_step: null,
                  translate_only: true,
                },
              },
            ],
          },
        },
        policy_version: "processing-v1",
        idempotency_key: translateJobId,
        created_at: now,
        policy: {
          max_retries: 0,
          max_attempts: 4,
          max_network_bytes: 1024,
          max_model_calls: 0,
        },
        targets: [
          {
            target_id: `${translateJobId}:0`,
            job_id: translateJobId,
            ordinal: 0,
            literature_id: null,
            version_role: null,
            stage: "completed",
            disposition: "completed",
            next_eligible_at: null,
          },
        ],
      });
      await jobs.updateJob(translateJobId, "running");

      const expectedArchive = { total: 4, done: 1, published: 3 };
      const expectedTranslate = { total: 1, done: 1 };

      // 1. Task list baseline (HTTP /api/tasks).
      const listResponse = await httpGet("/api/tasks?limit=20");
      const listed = listResponse.tasks as {
        job_id: string;
        progress: unknown;
      }[];
      const listedArchive = listed.find((t) => t.job_id === archiveJobId)!;
      const listedTranslate = listed.find((t) => t.job_id === translateJobId)!;
      expect(parseTaskProgress(listedArchive.progress)).toEqual(
        expectedArchive,
      );
      expect(parseTaskProgress(listedTranslate.progress)).toEqual(
        expectedTranslate,
      );

      // 2. HTTP task detail (/api/tasks/:id).
      const httpArchive = (await httpGet(`/api/tasks/${archiveJobId}`))
        .task as Record<string, unknown>;
      expect(parseTaskProgress(httpArchive.progress)).toEqual(expectedArchive);
      const httpTranslate = (await httpGet(`/api/tasks/${translateJobId}`))
        .task as Record<string, unknown>;
      expect(parseTaskProgress(httpTranslate.progress)).toEqual(
        expectedTranslate,
      );

      // 3. MCP read_task, inspect_task, and runtime_read_task.
      for (const tool of ["read_task", "inspect_task"] as const) {
        const detail = await mcpCall(tool, { job_id: archiveJobId });
        expect(parseTaskProgress(detail.progress)).toEqual(expectedArchive);
        const translateDetail = await mcpCall(tool, { job_id: translateJobId });
        expect(parseTaskProgress(translateDetail.progress)).toEqual(
          expectedTranslate,
        );
      }
      const runtimeDetail = (
        await mcpCall("runtime_read_task", { job_id: archiveJobId })
      ).task as Record<string, unknown>;
      expect(parseTaskProgress(runtimeDetail.progress)).toEqual(
        expectedArchive,
      );

      // 4. CLI jobs inspect.
      const cliArchive = await cliInspect(archiveJobId);
      expect(parseTaskProgress(cliArchive.progress)).toEqual(expectedArchive);
      const cliTranslate = await cliInspect(translateJobId);
      expect(parseTaskProgress(cliTranslate.progress)).toEqual(
        expectedTranslate,
      );
    } finally {
      await client.close();
      await host.close();
      await server.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
