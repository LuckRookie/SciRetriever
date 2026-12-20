import { expect, it } from "vitest";
import { DshAgentRuntime } from "../src/agents/dsh/runtime.js";
import { AgentFailure } from "../src/agents/protocol.js";
import { withActivity } from "../src/logging/activity.js";
import { processorFixture } from "./processor-fixture.js";
import {
  AgentTraceService,
  traceSummary,
} from "../src/application/agent-traces.js";

it(
  "keeps bounded, image-free tool history and expires ended sessions without deleting results",
  { timeout: 0 },
  async () => {
    const e = await processorFixture();
    try {
      await e.build(e.parseRequest);
      await e.app.processors!.runBatch({
        schema_version: 1,
        idempotency_key: "traces-summary",
        name: "Trace summary",
        processor: { id: "summary", version: "2" },
        spec: {},
        inputs: [
          { kind: "literature", literature_id: e.parseRequest.literature_id },
        ],
      });
      const results = await e.app.processorRead!.list(),
        id = String(results.items[0]!.result_id);
      const sessions = await e.app.database.review<{
        items: {
          session_id: string;
          status: string;
          calls: number;
          input_tokens: number;
        }[];
      }>("session-list", {});
      expect(sessions.items.length).toBeGreaterThan(0);
      const summary = sessions.items.find((s) => s.input_tokens === 100)!;
      expect(summary).toMatchObject({ status: "completed", calls: 2 });
      const history = await e.app.database.review<{
        events: { kind: string; value: Record<string, unknown> }[];
      }>("session-read", { session_id: summary.session_id });
      expect(
        history.events.some(
          (e) => e.kind === "tool-start" && e.value.name === "submit_result",
        ),
      ).toBe(true);
      const traces = new AgentTraceService(e.app.database);
      const sink = await traces.start({
        session_id: "bounded-session",
        role: "proofreading",
        provider: "fixture",
        model: "fake",
        context: {
          actor: "web-session:fixture",
          job_id: "trace-ttl-job",
          literature_id: e.parseRequest.literature_id,
        },
        subject: { asset_id: e.parseRequest.asset_id, page: 0 },
      });
      sink.event("tool-result", {
        parts: [{ media_type: "image/png", data: new Uint8Array([1, 2, 3]) }],
        password: "should-never-persist",
        auth: "secret-auth",
        token: "secret-token",
        nested: {
          text: '[{"token":"secret-json-token","reasoning_content":"hidden-reasoning"}]',
        },
        text: "Bearer forbidden-token",
        url: "https://example.org/pdf?api_key=secret",
      });
      for (let n = 0; n < 600; n++)
        sink.event("tool-result", { text: "x".repeat(4000) });
      sink.usage(4, 1000, 200);
      await sink.finish("completed");
      const bounded = await e.app.database.review<{
        session: { truncated: number; event_bytes: number; calls: number };
        events: unknown[];
      }>("session-read", { session_id: "bounded-session" });
      expect(bounded.session).toMatchObject({ truncated: 1, calls: 4 });
      expect(bounded.session.event_bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect(JSON.stringify(bounded)).not.toMatch(
        /should-never-persist|forbidden-token|api_key=secret|1,2,3|secret-auth|secret-token|secret-json-token|hidden-reasoning/,
      );
      expect(
        JSON.stringify(
          traceSummary({
            parts: [
              { media_type: "image/png", data: new Uint8Array([1, 2, 3]) },
            ],
          }),
        ),
      ).not.toContain("1,2,3");
      const active = await traces.start({
        session_id: "active-session",
        role: "analysis",
        provider: "fixture",
        model: "fake",
        context: { actor: "cli:fixture" },
        subject: {},
      });
      const date = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
      await traces.cleanup(date);
      await traces.cleanup(date);
      expect(
        await e.app.database.review("session-read", {
          session_id: "bounded-session",
        }),
      ).toBeNull();
      expect(
        await e.app.database.review("session-read", {
          session_id: "active-session",
        }),
      ).not.toBeNull();
      expect(await e.app.processorRead!.byId(id)).not.toBeNull();
      const { DatabaseSync } = await import("node:sqlite");
      const { join } = await import("node:path");
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        expect(
          db
            .prepare(
              "SELECT calls,input_tokens,output_tokens FROM task_model_usage WHERE job_id=?",
            )
            .get("trace-ttl-job"),
        ).toEqual({ calls: 4, input_tokens: 1000, output_tokens: 200 });
      } finally {
        db.close();
      }
      await active.finish("cancelled");

      // Prompt cache telemetry persists in agent_sessions.subject_json and agent_session_events.
      const cacheSink = await traces.start({
        session_id: "cache-telemetry-session",
        role: "translation",
        provider: "fixture",
        model: "fake",
        context: {
          actor: "test:cache",
          literature_id: e.parseRequest.literature_id,
          operation: "layers",
        },
        subject: { kind: "layers" },
      });
      cacheSink.usage(1, 0, 0);
      cacheSink.usage(0, 1200, 180, {
        cached_input_tokens: 900,
        cache_write_tokens: 150,
      });
      cacheSink.event("model-response", {
        elapsed_ms: 42,
        input_tokens: 1200,
        output_tokens: 180,
        cached_input_tokens: 900,
        cache_write_tokens: 150,
      });
      await cacheSink.finish("completed");
      const cachedRead = await e.app.database.review<{
        session: {
          calls: number;
          input_tokens: number;
          output_tokens: number;
          subject: Record<string, unknown>;
        };
        events: { kind: string; value: Record<string, unknown> }[];
      }>("session-read", { session_id: "cache-telemetry-session" });
      expect(cachedRead.session.subject).toMatchObject({
        kind: "layers",
        cached_input_tokens: 900,
        cache_write_tokens: 150,
      });
      const usageEvents = cachedRead.events.filter((ev) => ev.kind === "usage");
      expect(usageEvents.at(-1)?.value).toEqual({
        calls: 1,
        input_tokens: 1200,
        output_tokens: 180,
        cached_input_tokens: 900,
        cache_write_tokens: 150,
      });
      const respEvent = cachedRead.events.find(
        (ev) => ev.kind === "model-response",
      );
      expect(respEvent?.value).toEqual({
        elapsed_ms: 42,
        input_tokens: 1200,
        output_tokens: 180,
        cached_input_tokens: 900,
        cache_write_tokens: 150,
      });
      await traces.close();
    } finally {
      await e.close();
    }
  },
);

it("records structured model-failed and model-response events queryable by literature and step", async () => {
  const e = await processorFixture();
  const traces = new AgentTraceService(e.app.database);
  await traces.initialize();
  let attempt = 0;
  const runtime = new DshAgentRuntime(
    [
      {
        role: "proofreading",
        provider: "fixture",
        model: "fake-model",
        capabilities: ["structured_text", "image_input", "tool_decision"],
        reasoning: "default",
        stream: true,
        context_window_tokens: 32_000,
        max_output_tokens: 4096,
        adapter: {
          provider: "fixture",
          model: "fake-model",
          execute: async (_call, _opts, _signal, lifecycle) => {
            lifecycle?.onDispatched();
            throw new AgentFailure("agent-remote", true, {
              http_status: 503,
              remote_error_type: "server_error",
              remote_error_code: "service_unavailable",
              retry_after_ms: 15_000,
            });
          },
          executeModel: async (_req, _opts, _signal, lifecycle) => {
            attempt++;
            lifecycle?.onDispatched();
            await new Promise((r) => setTimeout(r, 15));
            if (attempt === 1) {
              throw new AgentFailure("agent-remote", true, {
                http_status: 200,
                remote_error_type: "server_error",
                remote_error_code: "server_error",
                retry_after_ms: 20_000,
              });
            }
            return {
              message: {
                role: "assistant",
                parts: [{ media_type: "text/plain", text: "done" }],
              },
              stop_reason: "complete",
              provenance: {
                provider: "fixture",
                model: "fake-model",
                usage: { input_tokens: 120, output_tokens: 40 },
              },
            };
          },
        },
      },
    ],
    traces,
  );
  const literatureId = e.parseRequest.literature_id;
  try {
    await withActivity(
      {
        actor: "test:trace",
        literature_id: literatureId,
        operation: "proofread",
      },
      async () => {
        const failedSession = await runtime.createSession({
          id: "archive-proofread-fail-1",
          role: "proofreading",
          trace: { kind: "proofread", page: 0 },
          input_sha256: "a".repeat(64),
          system: "proofread",
          tools: [],
        });
        const r1 = await failedSession.run(
          { parts: [{ media_type: "text/plain", text: "page 0" }] },
          {
            admitRequest: () => ({ onDispatched() {} }),
            executeTool: async () => ({ status: "error", parts: [] }),
          },
        );
        expect(r1).toMatchObject({
          status: "failed",
          error_code: "agent-remote",
          retryable: true,
          retry_after_ms: 20_000,
        });
        await failedSession.close();

        const okSession = await runtime.createSession({
          id: "archive-proofread-ok-1",
          role: "proofreading",
          trace: { kind: "proofread", page: 0 },
          input_sha256: "a".repeat(64),
          system: "proofread",
          tools: [],
        });
        const r2 = await okSession.run(
          { parts: [{ media_type: "text/plain", text: "page 0 retry" }] },
          {
            admitRequest: () => ({ onDispatched() {} }),
            executeTool: async () => ({ status: "error", parts: [] }),
          },
        );
        expect(r2.status).toBe("completed");
        await okSession.close();

        await expect(
          runtime.execute({
            role: "proofreading",
            messages: [
              {
                role: "user",
                parts: [{ media_type: "text/plain", text: "single call" }],
              },
            ],
            required_capabilities: ["structured_text"],
            input_sha256: "b".repeat(64),
          }),
        ).rejects.toMatchObject({
          code: "agent-remote",
          http_status: 503,
          remote_error_code: "service_unavailable",
        });
      },
    );

    const history = await e.app.database.review<{
      events: { kind: string; value: Record<string, unknown> }[];
    }>("session-read", { session_id: "archive-proofread-fail-1" });
    const failedEvent = history.events.find((ev) => ev.kind === "model-failed");
    expect(failedEvent).toBeDefined();
    expect(failedEvent!.value).toMatchObject({
      purpose: "inference",
      code: "agent-remote",
      retryable: true,
      http_status: 200,
      remote_error_type: "server_error",
      remote_error_code: "server_error",
      retry_after_ms: 20_000,
      elapsed_ms: expect.any(Number),
    });
    expect(failedEvent!.value.elapsed_ms).toBeGreaterThanOrEqual(10);

    const { DatabaseSync } = await import("node:sqlite");
    const { join } = await import("node:path");
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const row = db
        .prepare(
          `SELECT
             s.literature_id,
             COALESCE(json_extract(s.subject_json, '$.kind'), s.role) AS step,
             COUNT(*) AS model_calls,
             SUM(CASE WHEN e.kind = 'model-response' THEN 1 ELSE 0 END) AS ok_calls,
             SUM(CASE WHEN e.kind = 'model-failed' THEN 1 ELSE 0 END) AS failed_calls,
             SUM(CASE WHEN e.kind = 'model-response' THEN json_extract(e.payload_json, '$.elapsed_ms') ELSE 0 END) AS ok_ms,
             SUM(CASE WHEN e.kind = 'model-failed' THEN json_extract(e.payload_json, '$.elapsed_ms') ELSE 0 END) AS failed_ms
           FROM agent_sessions s
           JOIN agent_session_events e ON e.session_id = s.session_id
           WHERE s.literature_id = ? AND e.kind IN ('model-response', 'model-failed')
           GROUP BY s.literature_id, step`,
        )
        .get(literatureId) as Record<string, unknown>;
      expect(row).toMatchObject({
        literature_id: literatureId,
        step: "proofread",
        model_calls: 3,
        ok_calls: 1,
        failed_calls: 2,
      });
      expect(Number(row.ok_ms)).toBeGreaterThanOrEqual(10);
      expect(Number(row.failed_ms)).toBeGreaterThanOrEqual(10);
    } finally {
      db.close();
    }
  } finally {
    await runtime.close();
    await traces.close();
    await e.close();
  }
});
