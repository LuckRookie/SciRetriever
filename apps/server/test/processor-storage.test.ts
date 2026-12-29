import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runCli } from "../src/cli/main.js";
import { submitProcessor } from "../src/entry/processor-operations.js";
import { describe, it, expect, vi } from "vitest";
import { processorFixture as coreProcessingFixture } from "./processor-fixture.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { queryProcessors } from "../src/entry/processor-operations.js";
describe("durable processor batches", () => {
  it("publishes legacy references, immutable member collections and searchable content through the production graph", async () => {
    const env = await coreProcessingFixture();
    try {
      await env.build(env.parseRequest);
      const request = {
        schema_version: 1,
        idempotency_key: "processor-first",
        name: "fixture collection",
        processor: { id: "summary", version: "2" },
        spec: {},
        inputs: [
          {
            kind: "literature",
            literature_id: env.parseRequest.literature_id,
          },
        ],
      };
      const state = await env.app.processors!.runBatch(request);
      expect(state.failures).toEqual([]);
      expect(state.collections).toHaveLength(1);
      const sameRun = await env.app.processors!.runBatch(request);
      expect(sameRun.job.job_id).toBe(state.job.job_id);
      expect(sameRun.collections).toHaveLength(1);
      const summary = state.collections[0] as {
        collection_id: string;
        computed: number;
        reused: number;
      };
      expect(summary.computed).toBe(1);
      const collection = await env.app.processorRead!.collection(
        summary.collection_id,
      );
      expect(collection!.members).toHaveLength(1);
      const member = collection!.members[0]!.result!;
      const result = await env.app.processorRead!.byId(member.result_id);
      expect(result!.result.content.kind).toBe("report");
      const calls = env.modelCalls;
      const reused = await env.app.processors!.runBatch({
        ...request,
        idempotency_key: "processor-second",
      });
      expect(reused.collections[0]).toMatchObject({ computed: 0, reused: 1 });
      expect(env.modelCalls).toBe(calls);
      const query = await createQueryApplication(env.app.home);
      try {
        expect(query.readiness.status).toBe("ready");
        expect(
          (await query.processorRead!.search("finding")).items.length,
        ).toBeGreaterThan(0);
        expect(
          await queryProcessors(query, "export", {
            result_id: member.result_id,
            format: "json",
          }),
        ).toHaveProperty("content");
        const rows = await query.processorRead!.query({
          collection_id: summary.collection_id,
          result_ids: [],
          filters: [],
          sort: null,
          limit: 20,
          offset: 0,
        });
        expect(rows.items).toHaveLength(1);
        expect(env.modelCalls).toBe(calls);
      } finally {
        await query.close();
      }
      // An index that lost its rows is made again as the page says.
      const db = new DatabaseSync(join(env.app.home, "catalog.sqlite"));
      try {
        db.exec("DELETE FROM processor_result_fts");
      } finally {
        db.close();
      }
      await expect(
        env.app.processorRead!.search("finding"),
      ).rejects.toMatchObject({ code: "processor-index-stale" });
      const rebuilt = await runCli(["maintenance", "rebuild-processor-index"], {
        home: env.app.home,
        stdout: () => undefined,
      });
      expect(rebuilt.code).toBe(0);
      expect(
        (await env.app.processorRead!.search("finding")).items.length,
      ).toBeGreaterThan(0);
      expect(env.modelCalls).toBe(calls);
    } finally {
      await env.close();
    }
  }, 30000);
  it("submits, runs, and reuses the result when the same work is asked for again", async () => {
    const env = await coreProcessingFixture();
    try {
      await env.build(env.parseRequest);
      env.setModel((input) => ({
        answer: true,
        source_ids: [input.segments![0]!.segment_id],
        reason: null,
      }));
      const request = {
        schema_version: 1,
        idempotency_key: "cli-processor",
        name: "interface batch",
        processor: { id: "labels", version: "2" },
        spec: { question: "a finding", answer_type: "boolean" },
        inputs: [
          {
            kind: "literature",
            literature_id: env.parseRequest.literature_id,
          },
        ],
      };
      const job = await submitProcessor(env.app, request, false);
      expect(env.modelCalls).toBe(0);
      const firstRun = await env.app.processingTasks!.run(job.job_id);
      expect(firstRun.collections[0]).toMatchObject({ computed: 1, reused: 0 });
      // The same work under another key, started at once: nothing to compute.
      const again = (await submitProcessor(
        env.app,
        { ...request, idempotency_key: "again-processor" },
        true,
      )) as { job_id: string };
      await vi.waitFor(
        async () => {
          const state = await env.app.processingTasks!.read(again.job_id);
          expect(state.collections[0]).toMatchObject({
            computed: 0,
            reused: 1,
            failed: 0,
          });
        },
        { timeout: 20_000, interval: 100 },
      );
      expect(env.modelCalls).toBe(1);
    } finally {
      await env.close();
    }
  }, 30000);
  // Reached 3.5 s under Full (36/12) load, too close to the 5 s default.
  it.each(["overview", "detailed", "question"] as const)(
    "publishes summary %s with readable evidence",
    async (purpose) => {
      const env = await coreProcessingFixture();
      try {
        await env.build(env.parseRequest);
        const state = await env.app.processors!.runBatch({
          schema_version: 1,
          idempotency_key: purpose,
          name: purpose,
          processor: { id: "summary", version: "2" },
          spec: {
            purpose,
            question: purpose === "question" ? "What was measured?" : null,
          },
          inputs: [
            {
              kind: "literature",
              literature_id: env.parseRequest.literature_id,
            },
          ],
        });
        expect(state.failures).toEqual([]);
        const ref = (
          state.results[0] as {
            result: { result_id: string; content_sha256: string };
          }
        ).result;
        const saved = await env.app.processorRead!.byId(ref.result_id);
        expect(saved!.result.content.kind).toBe("report");
        const records = await env.app.processorRead!.records({
          kind: "result",
          input_id: "r",
          ...ref,
          record_ids: null,
        });
        expect(records.length).toBeGreaterThan(0);
        const resolved = await env.app.processorRead!.verifyCitation(
          records[0]!.citation,
        );
        expect(resolved.literature_ids).toEqual([
          env.parseRequest.literature_id,
        ]);
        expect(resolved.evidence.length).toBeGreaterThan(0);
      } finally {
        await env.close();
      }
    },
    30000,
  );
});
