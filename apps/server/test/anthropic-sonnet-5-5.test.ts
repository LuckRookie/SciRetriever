import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AnthropicMessagesAdapter } from "../src/agents/anthropic.js";
import {
  clearAnthropicCapabilities,
  getAnthropicCapabilities,
  probeAnthropicCapabilities,
  recordAnthropicCapabilities,
  THINKING_MIN_MAX_TOKENS,
} from "../src/agents/anthropic-capabilities.js";
import { DshAgentRuntime } from "../src/agents/dsh/runtime.js";
import {
  executeModelProbe,
  PROBE_STOP_TOOL,
  PROBE_TEXT_PAYLOAD,
  probeImage,
  type ProbeModelTarget,
} from "../src/agents/probe.js";
import {
  OpenAIChatAdapter,
  OpenAIResponsesAdapter,
} from "../src/agents/openai.js";
import { NetworkConnectionError } from "../src/network/connection.js";
import { NetworkHttpError } from "../src/network/http.js";
import {
  AgentFailure,
  type AgentCall,
  type AgentCapability,
  type AgentRole,
  type AgentTransport,
  type AgentUsage,
  type ReasoningEffort,
} from "../src/agents/protocol.js";

type AgentTransportRequest = Parameters<AgentTransport>[0];

function makeAnthropicRuntime(
  role: AgentRole,
  capabilities: readonly AgentCapability[],
  transport: AgentTransport,
): DshAgentRuntime {
  return new DshAgentRuntime([
    {
      role,
      provider: "anthropic",
      model: MODEL,
      capabilities,
      reasoning: "medium",
      stream: false,
      context_window_tokens: 200_000,
      max_output_tokens: 16_384,
      adapter: new AnthropicMessagesAdapter({
        provider: "anthropic",
        model: MODEL,
        endpoint: ENDPOINT,
        credential: "secret",
        adaptive_thinking: false,
        transport,
      }),
    },
  ]);
}
import { createBrowserCapability } from "../src/browser/decision.js";
import { dshMetadataProposer } from "../src/literature/metadata-agent.js";
import { NetworkBudgetCoordinator } from "../src/network/budget.js";

const ENDPOINT = "https://api.anthropic.example.test/v1/messages";
const MODEL = "claude-sonnet-5-5";
const ARBITRARY_MODEL = "opaque-strict-model-id";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function jsonResponse(status: number, body: unknown) {
  return {
    status,
    headers: [["content-type", "application/json"]] as readonly (readonly [
      string,
      string,
    ])[],
    body: encoder.encode(JSON.stringify(body)),
  };
}

function parseBody(req: AgentTransportRequest): Record<string, unknown> {
  return JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
}

function assertNoForbiddenWireFields(
  req: AgentTransportRequest,
  body: Record<string, unknown>,
) {
  // Sampling parameters must never be sent to Anthropic.
  expect(body).not.toHaveProperty("temperature");
  expect(body).not.toHaveProperty("top_p");
  expect(body).not.toHaveProperty("top_k");
  // Server-side fallbacks (beta) are intentionally disabled.
  expect(body).not.toHaveProperty("fallback");
  expect(body).not.toHaveProperty("fallbacks");
  const headerNames = req.headers.map(([k]) => k.toLowerCase());
  expect(headerNames).not.toContain("anthropic-beta");
}

function assertStrictSonnet55Wire(
  req: AgentTransportRequest,
  body: Record<string, unknown>,
) {
  assertNoForbiddenWireFields(req, body);
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice as Record<string, unknown>;
    expect(tc.type).not.toBe("any");
    expect(tc.type).not.toBe("tool");
  }
  if (body.thinking !== undefined) {
    const thinking = body.thinking as Record<string, unknown>;
    expect(thinking.type).not.toBe("disabled");
    if (thinking.type === "between_tools") {
      expect(Object.keys(thinking)).toEqual(["type"]);
      const effort = (body.output_config as Record<string, unknown> | undefined)
        ?.effort;
      expect(effort).not.toBe("xhigh");
      expect(effort).not.toBe("max");
    }
  }
}

/**
 * Simulated Anthropic Sonnet 5.5 HTTP handler that enforces all documented 400
 * incompatibilities strictly without checking model names.
 */
function createSonnet55Server(
  onAccepted: (
    body: Record<string, unknown>,
    req: AgentTransportRequest,
  ) => ReturnType<typeof jsonResponse>,
): {
  readonly transport: AgentTransport;
  readonly requests: {
    readonly req: AgentTransportRequest;
    readonly body: Record<string, unknown>;
  }[];
} {
  const requests: {
    readonly req: AgentTransportRequest;
    readonly body: Record<string, unknown>;
  }[] = [];
  const transport: AgentTransport = async (req) => {
    req.onDispatched?.();
    const body = parseBody(req);
    requests.push({ req, body });
    if ("temperature" in body || "top_p" in body || "top_k" in body) {
      return jsonResponse(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "temperature, top_p, and top_k are not supported",
        },
      });
    }
    const thinking = body.thinking as Record<string, unknown> | undefined;
    if (thinking?.type === "disabled") {
      return jsonResponse(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "thinking.type 'disabled' is not supported on this model; use 'between_tools' or 'adaptive'",
        },
      });
    }
    if (thinking?.type === "between_tools") {
      if (Object.keys(thinking).length !== 1) {
        return jsonResponse(400, {
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "thinking.type 'between_tools' does not accept display or budget_tokens",
          },
        });
      }
      const effort = (body.output_config as Record<string, unknown> | undefined)
        ?.effort;
      if (effort === "xhigh" || effort === "max") {
        return jsonResponse(400, {
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "thinking.type 'between_tools' is only supported for effort <= high",
          },
        });
      }
    }
    const toolChoice = body.tool_choice as Record<string, unknown> | undefined;
    if (toolChoice?.type === "any" || toolChoice?.type === "tool") {
      return jsonResponse(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "tool_choice type 'any' and 'tool' are not supported on this model",
        },
      });
    }
    return onAccepted(body, req);
  };
  return { transport, requests };
}

beforeEach(() => {
  clearAnthropicCapabilities();
});

afterEach(() => {
  clearAnthropicCapabilities();
});

describe("Anthropic capability probing & Sonnet 5.5 compatibility", () => {
  it("probes capabilities generically (no model-name matching) and completes text + image probes cleanly", async () => {
    const server = createSonnet55Server((body) => {
      const model = String(body.model);
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        return jsonResponse(200, {
          type: "message",
          role: "assistant",
          model,
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_probe_1",
              name: PROBE_STOP_TOOL.name,
              input: { received: true },
            },
          ],
          usage: { input_tokens: 12, output_tokens: 8 },
        });
      }
      return jsonResponse(200, {
        type: "message",
        role: "assistant",
        model,
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"ok":true}' }],
        usage: { input_tokens: 10, output_tokens: 4 },
      });
    });

    const target: ProbeModelTarget = {
      provider_name: "anthropic",
      model_name: ARBITRARY_MODEL,
      model_reference: `anthropic/${ARBITRARY_MODEL}`,
      endpoint: ENDPOINT,
      origin: "https://api.anthropic.example.test",
      api: "anthropic-messages",
      credential: "test-secret",
      reasoning: "medium",
      adaptive_thinking: false,
      stream: false,
      image: true,
    };

    const coordinator = new NetworkBudgetCoordinator();
    const textResult = await executeModelProbe(
      target,
      {
        coordinator,
        role: "analysis",
        capabilities: ["structured_text"],
        transport: server.transport,
      },
      false,
    );
    expect(textResult.kind).toBe("structured");
    expect(getAnthropicCapabilities(ENDPOINT, ARBITRARY_MODEL)).toEqual({
      thinking_disabled: false,
      forced_tool_choice: false,
    });
    // Requests: [0] disabled probe (400), [1] any probe (400), [2] actual text probe (200)
    expect(server.requests).toHaveLength(3);
    assertStrictSonnet55Wire(server.requests[2]!.req, server.requests[2]!.body);
    expect(server.requests[2]!.body.thinking).toEqual({
      type: "between_tools",
    });
    expect(server.requests[2]!.body.output_config).toMatchObject({
      effort: "medium",
      format: { type: "json_schema" },
    });

    // Now run the image probe (requires tool call) using the probed capabilities.
    const imageResult = await executeModelProbe(
      target,
      {
        coordinator,
        role: "browser",
        capabilities: ["image_input", "tool_decision"],
        transport: server.transport,
      },
      true,
    );
    expect(imageResult.kind).toBe("tool");
    const actualImageReq = server.requests.at(-1)!;
    assertStrictSonnet55Wire(actualImageReq.req, actualImageReq.body);
    expect(actualImageReq.body.tool_choice).toEqual({ type: "auto" });
    expect(actualImageReq.body.tools).toEqual([
      expect.objectContaining({ name: PROBE_STOP_TOOL.name, strict: true }),
    ]);
    expect(actualImageReq.body.thinking).toEqual({ type: "between_tools" });
    expect(JSON.stringify(actualImageReq.body.system)).toContain(
      PROBE_STOP_TOOL.name,
    );
  });

  it("detects legacy Anthropic models that accept disabled thinking and forced tool_choice", async () => {
    const seen: Record<string, unknown>[] = [];
    const transport: AgentTransport = async (req) => {
      const body = parseBody(req);
      seen.push(body);
      return jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: "legacy-claude",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 5, output_tokens: 2 },
      });
    };

    const caps = await probeAnthropicCapabilities(
      { endpoint: ENDPOINT, model_name: "legacy-claude", credential: "k" },
      transport,
      PROBE_STOP_TOOL,
      PROBE_TEXT_PAYLOAD,
      64,
    );
    expect(caps).toEqual({
      thinking_disabled: true,
      forced_tool_choice: true,
    });
    expect(seen[0]?.thinking).toEqual({ type: "disabled" });
    expect(seen[1]?.tool_choice).toEqual({ type: "any" });
  });

  it("treats older models rejecting the thinking field itself as thinking_disabled: true", async () => {
    const transport: AgentTransport = async (req) => {
      const body = parseBody(req);
      if (body.thinking !== undefined) {
        return jsonResponse(400, {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "thinking: Extra inputs are not permitted",
          },
        });
      }
      return jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: "claude-3-haiku",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 5, output_tokens: 2 },
      });
    };

    const caps = await probeAnthropicCapabilities(
      { endpoint: ENDPOINT, model_name: "claude-3-haiku", credential: "k" },
      transport,
      PROBE_STOP_TOOL,
      PROBE_TEXT_PAYLOAD,
      64,
    );
    expect(caps).toEqual({
      thinking_disabled: true,
      forced_tool_choice: true,
    });
  });

  it("degrades forced tool_choice to auto + strict: true + system instruction and auto-discovers on cold start", async () => {
    const server = createSonnet55Server((body) =>
      jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "submit_answer",
            input: { value: 42 },
          },
        ],
        usage: { input_tokens: 20, output_tokens: 10 },
      }),
    );

    const adapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: server.transport,
    });

    const toolCall: AgentCall = {
      role: "analysis",
      messages: [
        {
          role: "system",
          parts: [{ media_type: "text/plain", text: "Base instructions." }],
        },
        {
          role: "user",
          parts: [{ media_type: "text/plain", text: "Compute answer." }],
        },
      ],
      required_capabilities: ["tool_decision"],
      input_sha256: "a".repeat(64),
      tools: [
        {
          name: "submit_answer",
          description: "Submit the answer",
          parameters: {
            type: "object",
            properties: { value: { type: "number" } },
            required: ["value"],
            additionalProperties: false,
          },
        },
      ],
      max_output_tokens: 256,
    };

    // Cold start: attempt 1 hits 400 on `any`, caches forced_tool_choice=false, retries once with `auto`.
    const first = await adapter.execute(toolCall, {
      reasoning: "medium",
      stream: false,
    });
    expect(first).toMatchObject({
      kind: "tool",
      name: "submit_answer",
      arguments: { value: 42 },
    });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]!.body.tool_choice).toEqual({ type: "any" });

    const degraded = server.requests[1]!;
    assertStrictSonnet55Wire(degraded.req, degraded.body);
    expect(degraded.body.tool_choice).toEqual({ type: "auto" });
    expect(degraded.body.tools).toEqual([
      expect.objectContaining({ name: "submit_answer", strict: true }),
    ]);
    const sys = degraded.body.system as Record<string, unknown>[];
    expect(sys).toHaveLength(1);
    expect(sys[0]!.text).toContain("Base instructions.");
    expect(sys[0]!.text).toContain('calling the tool "submit_answer"');

    // Second call uses cached capability directly (only 1 HTTP request, never sends `any`).
    const second = await adapter.execute(toolCall, {
      reasoning: "medium",
      stream: false,
    });
    expect(second.kind).toBe("tool");
    expect(server.requests).toHaveLength(3);
    assertStrictSonnet55Wire(server.requests[2]!.req, server.requests[2]!.body);
    expect(server.requests[2]!.body.tool_choice).toEqual({ type: "auto" });
  });

  it("fails with agent-tool when model ignores required tool under auto", async () => {
    recordAnthropicCapabilities(ENDPOINT, MODEL, {
      forced_tool_choice: false,
      thinking_disabled: false,
    });
    const server = createSonnet55Server((body) =>
      jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "end_turn",
        content: [{ type: "text", text: "I will not call the tool." }],
        usage: { input_tokens: 10, output_tokens: 8 },
      }),
    );
    const adapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: server.transport,
    });
    const call: AgentCall = {
      role: "analysis",
      messages: [
        { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
      ],
      required_capabilities: ["tool_decision"],
      input_sha256: "b".repeat(64),
      tools: [PROBE_STOP_TOOL],
      max_output_tokens: 128,
    };
    await expect(
      adapter.execute(call, { reasoning: "medium", stream: false }),
    ).rejects.toMatchObject({ code: "agent-tool" });
    assertStrictSonnet55Wire(server.requests[0]!.req, server.requests[0]!.body);
  });

  it("handles adaptive_thinking: false with between_tools (<= high) and max_tokens floor (> high)", async () => {
    recordAnthropicCapabilities(ENDPOINT, MODEL, {
      forced_tool_choice: false,
      thinking_disabled: false,
    });
    const server = createSonnet55Server((body) =>
      jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"ok":true}' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );
    const adapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: server.transport,
    });
    const baseCall: AgentCall = {
      role: "analysis",
      messages: [
        { role: "user", parts: [{ media_type: "text/plain", text: "hi" }] },
      ],
      required_capabilities: ["structured_text"],
      input_sha256: "c".repeat(64),
      max_output_tokens: 2048,
    };

    for (const reasoning of [
      "default",
      "low",
      "medium",
      "high",
    ] as ReasoningEffort[]) {
      await adapter.execute(baseCall, { reasoning, stream: false });
      const latest = server.requests.at(-1)!;
      assertStrictSonnet55Wire(latest.req, latest.body);
      expect(latest.body.thinking).toEqual({ type: "between_tools" });
      expect(Object.keys(latest.body.thinking as object)).toEqual(["type"]);
      expect(latest.body.max_tokens).toBe(2048);
      if (reasoning === "default") {
        expect(latest.body.output_config).toBeUndefined();
      } else {
        expect(latest.body.output_config).toEqual({ effort: reasoning });
      }
    }

    for (const reasoning of ["xhigh", "max"] as ReasoningEffort[]) {
      await adapter.execute(baseCall, { reasoning, stream: false });
      const latest = server.requests.at(-1)!;
      assertStrictSonnet55Wire(latest.req, latest.body);
      expect(latest.body).not.toHaveProperty("thinking");
      expect(latest.body.output_config).toEqual({ effort: reasoning });
      expect(latest.body.max_tokens).toBe(THINKING_MIN_MAX_TOKENS);
    }

    // Larger caller max_output_tokens is preserved (never shrunk to the floor).
    await adapter.execute(
      { ...baseCall, max_output_tokens: 32_768 },
      { reasoning: "max", stream: false },
    );
    expect(server.requests.at(-1)!.body.max_tokens).toBe(32_768);

    // adaptive_thinking: true with reasoning: "default" still enforces the floor when thinking cannot be disabled.
    const adaptiveAdapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: true,
      transport: server.transport,
    });
    await adaptiveAdapter.execute(baseCall, {
      reasoning: "default",
      stream: false,
    });
    const defaultAdaptive = server.requests.at(-1)!;
    assertStrictSonnet55Wire(defaultAdaptive.req, defaultAdaptive.body);
    expect(defaultAdaptive.body).not.toHaveProperty("thinking");
    expect(defaultAdaptive.body.max_tokens).toBe(THINKING_MIN_MAX_TOKENS);
  });

  it("learns thinking_disabled=false at runtime when unrequested thinking truncates output, and retries with between_tools", async () => {
    const server = createSonnet55Server((body) => {
      if (body.thinking === undefined) {
        return jsonResponse(200, {
          type: "message",
          role: "assistant",
          model: String(body.model),
          stop_reason: "max_tokens",
          content: [
            {
              type: "thinking",
              thinking: "Default-on adaptive thinking consumed budget.",
              signature: "sig-1",
            },
          ],
          usage: { input_tokens: 100, output_tokens: 2048 },
        });
      }
      return jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"ok":true}' }],
        usage: { input_tokens: 100, output_tokens: 10 },
      });
    });

    const adapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: server.transport,
    });

    const result = await adapter.execute(
      {
        role: "analysis",
        messages: [
          { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
        ],
        required_capabilities: ["structured_text"],
        input_sha256: "e".repeat(64),
        max_output_tokens: 2048,
      },
      { reasoning: "medium", stream: false },
    );

    expect(result).toMatchObject({ kind: "structured", value: { ok: true } });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]!.body).not.toHaveProperty("thinking");
    expect(server.requests[1]!.body.thinking).toEqual({
      type: "between_tools",
    });
    expect(getAnthropicCapabilities(ENDPOINT, MODEL)).toEqual({
      thinking_disabled: false,
    });
  });

  it("keeps output_config.format.json_schema and maps stop_reason refusal to agent-refusal", async () => {
    recordAnthropicCapabilities(ENDPOINT, MODEL, {
      forced_tool_choice: false,
      thinking_disabled: false,
    });
    let mode: "structured" | "refusal" = "structured";
    const server = createSonnet55Server((body) =>
      mode === "structured"
        ? jsonResponse(200, {
            type: "message",
            role: "assistant",
            model: String(body.model),
            stop_reason: "end_turn",
            content: [{ type: "text", text: '{"status":"ok"}' }],
            usage: { input_tokens: 15, output_tokens: 6 },
          })
        : jsonResponse(200, {
            type: "message",
            role: "assistant",
            model: String(body.model),
            stop_reason: "refusal",
            content: [{ type: "text", text: "I cannot assist with that." }],
            usage: { input_tokens: 15, output_tokens: 6 },
          }),
    );

    const adapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: server.transport,
    });

    const structuredCall: AgentCall = {
      role: "analysis",
      messages: [
        { role: "user", parts: [{ media_type: "text/plain", text: "check" }] },
      ],
      required_capabilities: ["structured_text"],
      input_sha256: "f".repeat(64),
      response_schema: {
        type: "object",
        properties: { status: { type: "string" } },
        required: ["status"],
        additionalProperties: false,
      },
      max_output_tokens: 512,
    };

    const structured = await adapter.execute(structuredCall, {
      reasoning: "medium",
      stream: false,
    });
    expect(structured).toMatchObject({
      kind: "structured",
      value: { status: "ok" },
    });
    const req0 = server.requests[0]!;
    assertStrictSonnet55Wire(req0.req, req0.body);
    expect(req0.body.output_config).toEqual({
      effort: "medium",
      format: {
        type: "json_schema",
        schema: structuredCall.response_schema,
      },
    });
    expect(req0.body.thinking).toEqual({ type: "between_tools" });

    mode = "refusal";
    await expect(
      adapter.execute(structuredCall, { reasoning: "medium", stream: false }),
    ).rejects.toMatchObject({ code: "agent-refusal" });
  });

  it("nudges metadata-agent once when model omits tool call under auto, and fails clearly if it persists", async () => {
    recordAnthropicCapabilities(ENDPOINT, MODEL, {
      forced_tool_choice: false,
      thinking_disabled: false,
    });

    const fragments = [
      {
        fragment_id: "frag-1",
        page: 1,
        role: "title",
        text: "A Sample Paper Title",
      },
    ];

    // Case 1: turn 1 plain text -> repair nudge -> turn 2 calls submit_result -> succeeds.
    let turn = 0;
    const recoverServer = createSonnet55Server((body) => {
      turn++;
      if (turn === 1) {
        return jsonResponse(200, {
          type: "message",
          role: "assistant",
          model: String(body.model),
          stop_reason: "end_turn",
          content: [
            { type: "text", text: "The title is A Sample Paper Title." },
          ],
          usage: { input_tokens: 50, output_tokens: 15 },
        });
      }
      return jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "toolu_meta_1",
            name: "submit_result",
            input: { proposals: [] },
          },
        ],
        usage: { input_tokens: 70, output_tokens: 20 },
      });
    });

    const runtime1 = makeAnthropicRuntime(
      "analysis",
      ["structured_text", "tool_decision"],
      recoverServer.transport,
    );
    try {
      const proposer = dshMetadataProposer(runtime1)!;
      const out = await proposer.propose(fragments, undefined, {
        validate: () => ({ ok: true }),
      });
      expect(out.value).toEqual({ proposals: [] });
      expect(out.usage.calls).toBe(2);
      expect(recoverServer.requests).toHaveLength(2);
      for (const entry of recoverServer.requests) {
        assertStrictSonnet55Wire(entry.req, entry.body);
        expect(entry.body.tool_choice).toEqual({ type: "auto" });
        expect(entry.body.tools).toEqual([
          expect.objectContaining({ name: "submit_result", strict: true }),
        ]);
      }
    } finally {
      await runtime1.close();
    }

    // Case 2: model refuses to call submit_result on both turns -> explicit metadata-proposal-invalid.
    const failServer = createSonnet55Server((body) =>
      jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Plain text again." }],
        usage: { input_tokens: 50, output_tokens: 10 },
      }),
    );
    const runtime2 = makeAnthropicRuntime(
      "analysis",
      ["structured_text", "tool_decision"],
      failServer.transport,
    );
    try {
      const proposer = dshMetadataProposer(runtime2)!;
      await expect(
        proposer.propose(fragments, undefined, {
          validate: () => ({ ok: true }),
        }),
      ).rejects.toThrow("metadata-proposal-invalid");
      expect(failServer.requests).toHaveLength(2);
    } finally {
      await runtime2.close();
    }
  });

  it("degrades browser decision tool_choice and fails with browser-agent-no-action if model emits no tool call", async () => {
    recordAnthropicCapabilities(ENDPOINT, MODEL, {
      forced_tool_choice: false,
      thinking_disabled: false,
    });
    const server = createSonnet55Server((body) =>
      jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Looks like a PDF page." }],
        usage: { input_tokens: 80, output_tokens: 12 },
      }),
    );

    const runtime = makeAnthropicRuntime(
      "browser",
      ["image_input", "tool_decision"],
      server.transport,
    );

    const browser = createBrowserCapability(runtime);
    const session = await browser.open({
      session_id: "sess-1",
      literature_id: "lit-1",
    });

    try {
      await expect(
        session.run(
          {
            observation: {
              session_id: "sess-1",
              page_id: "page-1",
              document_generation: 1,
              observation_revision: 1,
              viewport_revision: 1,
              control_epoch: 1,
              article_id: "lit-1",
              frame_seq: 1,
              frame_available: true,
              frame_dropped: false,
              observed_at: "2026-12-21T00:00:00Z",
              url: "https://publisher.example.test/article/1",
              title: "Sample Article",
              text: "Download PDF",
              loading: false,
              partial: false,
              page_state: "NORMAL",
              capture_state: "NONE",
              viewport: {
                width: 1280,
                height: 720,
                device_scale_factor: 1,
              },
              elements: [],
              remaining: {
                actions: 5,
                model_calls: 5,
                bytes: 1_000_000,
                deadline_ms: 60_000,
              },
            },
            frame: probeImage().data,
            admitRequest: () => ({ onDispatched() {} }),
            executeAction: async () => ({ status: "success", code: "ok" }),
          },
          new AbortController().signal,
        ),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AgentFailure &&
          error.code === "browser-agent-no-action",
      );

      expect(server.requests).toHaveLength(1);
      assertStrictSonnet55Wire(
        server.requests[0]!.req,
        server.requests[0]!.body,
      );
      expect(server.requests[0]!.body.tool_choice).toEqual({ type: "auto" });
      expect(server.requests[0]!.body.tools).toEqual([
        expect.objectContaining({ name: "browser_action", strict: true }),
      ]);
      expect(server.requests[0]!.body.thinking).toEqual({
        type: "between_tools",
      });
    } finally {
      await session.close();
      await runtime.close();
    }
  });

  it("does not misclassify unrelated tool/schema 400 errors and only caches forced_tool_choice after retry succeeds", async () => {
    const toolCall: AgentCall = {
      role: "analysis",
      messages: [
        { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
      ],
      required_capabilities: ["tool_decision"],
      input_sha256: "1".repeat(64),
      tools: [PROBE_STOP_TOOL],
      max_output_tokens: 128,
    };

    for (const message of [
      "Tool names must be unique across any provided tools",
      "tools.0.input_schema: value did not match any of the tool schema variants",
    ]) {
      clearAnthropicCapabilities();
      let calls = 0;
      const adapter = new AnthropicMessagesAdapter({
        provider: "anthropic",
        model: MODEL,
        endpoint: ENDPOINT,
        credential: "secret",
        transport: async () => {
          calls++;
          return jsonResponse(400, {
            type: "error",
            error: { type: "invalid_request_error", message },
          });
        },
      });
      await expect(
        adapter.execute(toolCall, { reasoning: "medium", stream: false }),
      ).rejects.toMatchObject({ code: "agent-request", http_status: 400 });
      expect(calls).toBe(1);
      expect(getAnthropicCapabilities(ENDPOINT, MODEL)).toBeUndefined();
    }

    // Retry fails with a non-400 (outage): that outcome is reported, not the
    // first rejection, and the cache stays empty.
    clearAnthropicCapabilities();
    let attempt = 0;
    const failingRetryAdapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      transport: async () => {
        attempt++;
        if (attempt === 1) {
          return jsonResponse(400, {
            type: "error",
            error: {
              type: "invalid_request_error",
              code: "tool_choice_rejected",
              message: "tool_choice type 'any' is not supported",
            },
          });
        }
        return jsonResponse(500, {
          type: "error",
          error: { type: "api_error", message: "downstream failure" },
        });
      },
    });
    await expect(
      failingRetryAdapter.execute(toolCall, {
        reasoning: "medium",
        stream: false,
      }),
    ).rejects.toMatchObject({ http_status: 500 });
    expect(attempt).toBe(2);
    expect(getAnthropicCapabilities(ENDPOINT, MODEL)).toBeUndefined();
  });

  it("keeps OpenAI behavior unchanged for projectAgentResult and metadata-agent when no tool is called", async () => {
    const toolCall: AgentCall = {
      role: "analysis",
      messages: [
        { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
      ],
      required_capabilities: ["tool_decision"],
      input_sha256: "2".repeat(64),
      tools: [PROBE_STOP_TOOL],
      max_output_tokens: 128,
    };

    const chatAdapter = new OpenAIChatAdapter({
      provider: "openai",
      model: "gpt-test",
      endpoint: "https://api.openai.example.test/v1/chat/completions",
      credential: "secret",
      transport: async (req) => {
        req.onDispatched?.();
        return jsonResponse(200, {
          model: "gpt-test",
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: '{"ok":true}' },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        });
      },
    });
    await expect(
      chatAdapter.execute(toolCall, { reasoning: "default", stream: false }),
    ).resolves.toMatchObject({ kind: "structured", value: { ok: true } });

    const responsesAdapter = new OpenAIResponsesAdapter({
      provider: "openai",
      model: "gpt-test",
      endpoint: "https://api.openai.example.test/v1/responses",
      credential: "secret",
      transport: async (req) => {
        req.onDispatched?.();
        return jsonResponse(200, {
          status: "completed",
          model: "gpt-test",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: '{"ok":true}' }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 4 },
        });
      },
    });
    await expect(
      responsesAdapter.execute(toolCall, {
        reasoning: "default",
        stream: false,
      }),
    ).resolves.toMatchObject({ kind: "structured", value: { ok: true } });

    // OpenAI metadata-agent must NOT send a repair nudge when model omits tool call.
    let openaiCalls = 0;
    const openaiRuntime = new DshAgentRuntime([
      {
        role: "analysis",
        provider: "openai",
        model: "gpt-test",
        capabilities: ["structured_text", "tool_decision"],
        reasoning: "default",
        stream: false,
        context_window_tokens: 128_000,
        max_output_tokens: 4096,
        adapter: new OpenAIChatAdapter({
          provider: "openai",
          model: "gpt-test",
          endpoint: "https://api.openai.example.test/v1/chat/completions",
          credential: "secret",
          transport: async (req) => {
            req.onDispatched?.();
            openaiCalls++;
            return jsonResponse(200, {
              model: "gpt-test",
              choices: [
                {
                  finish_reason: "stop",
                  message: { role: "assistant", content: "Plain text only." },
                },
              ],
              usage: { prompt_tokens: 30, completion_tokens: 5 },
            });
          },
        }),
      },
    ]);
    try {
      const proposer = dshMetadataProposer(openaiRuntime)!;
      await expect(
        proposer.propose(
          [{ fragment_id: "f1", page: 1, role: "title", text: "Title" }],
          undefined,
          { validate: () => ({ ok: true }) },
        ),
      ).rejects.toThrow("metadata-proposal-invalid");
      expect(openaiCalls).toBe(1);
    } finally {
      await openaiRuntime.close();
    }
  });

  it("reports usage for both attempts on thinking-truncation retry and skips no-op retry when max_tokens >= floor", async () => {
    const server = createSonnet55Server((body) => {
      if (body.thinking === undefined) {
        return jsonResponse(200, {
          type: "message",
          role: "assistant",
          model: String(body.model),
          stop_reason: "max_tokens",
          content: [
            {
              type: "thinking",
              thinking: "Thinking consumed budget.",
              signature: "sig-usage-1",
            },
          ],
          usage: { input_tokens: 111, output_tokens: 2048 },
        });
      }
      return jsonResponse(200, {
        type: "message",
        role: "assistant",
        model: String(body.model),
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"ok":true}' }],
        usage: { input_tokens: 111, output_tokens: 12 },
      });
    });

    const runtime = makeAnthropicRuntime(
      "analysis",
      ["structured_text"],
      server.transport,
    );
    const usages: AgentUsage[] = [];
    let dispatched = 0;
    try {
      const res = await runtime.execute(
        {
          role: "analysis",
          messages: [
            { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
          ],
          required_capabilities: ["structured_text"],
          input_sha256: "3".repeat(64),
          max_output_tokens: 2048,
        },
        undefined,
        {
          onDispatched: () => {
            dispatched++;
          },
          onUsage: (u) => {
            usages.push({
              input_tokens: u.input_tokens,
              output_tokens: u.output_tokens,
            });
          },
        },
      );
      expect(res).toMatchObject({ kind: "structured", value: { ok: true } });
      // The retry must not tell the caller a second time (browser decisions
      // throw on a second dispatch).
      expect(dispatched).toBe(1);
      expect(usages).toEqual([
        { input_tokens: 111, output_tokens: 2048 },
        { input_tokens: 111, output_tokens: 12 },
      ]);
    } finally {
      await runtime.close();
    }

    // Also verify DSH session (dsh/model.ts) receives both onUsage reports.
    clearAnthropicCapabilities();
    const sessionRuntime = makeAnthropicRuntime(
      "analysis",
      ["structured_text", "tool_decision"],
      server.transport,
    );
    const sessionUsages: { input: number; output: number }[] = [];
    try {
      const session = await sessionRuntime.createSession({
        id: "thinking-usage-sess",
        role: "analysis",
        input_sha256: "4".repeat(64),
        system: "Be concise.",
        tools: [],
        max_output_tokens: 2048,
      });
      try {
        const turn = await session.run(
          { parts: [{ media_type: "text/plain", text: "go" }] },
          {
            admitRequest: () => ({
              onDispatched() {},
              onUsage(u) {
                sessionUsages.push({
                  input: u.input_tokens,
                  output: u.output_tokens,
                });
              },
            }),
            executeTool: async () => ({ status: "rejected", parts: [] }),
          },
        );
        expect(turn.status).toBe("completed");
        expect(sessionUsages).toEqual([
          { input: 111, output: 2048 },
          { input: 111, output: 12 },
        ]);
      } finally {
        await session.close();
      }
    } finally {
      await sessionRuntime.close();
    }

    // No-op retry guard: effort="max" with max_tokens >= THINKING_MIN_MAX_TOKENS must NOT retry.
    clearAnthropicCapabilities();
    let maxAttempts = 0;
    const noOpAdapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: async () => {
        maxAttempts++;
        return jsonResponse(200, {
          type: "message",
          role: "assistant",
          model: MODEL,
          stop_reason: "max_tokens",
          content: [
            {
              type: "thinking",
              thinking: "Exhausted large budget.",
              signature: "sig-max",
            },
          ],
          usage: { input_tokens: 500, output_tokens: THINKING_MIN_MAX_TOKENS },
        });
      },
    });
    await expect(
      noOpAdapter.execute(
        {
          role: "analysis",
          messages: [
            { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
          ],
          required_capabilities: ["structured_text"],
          input_sha256: "5".repeat(64),
          max_output_tokens: THINKING_MIN_MAX_TOKENS,
        },
        { reasoning: "max", stream: false },
      ),
    ).rejects.toMatchObject({
      code: "agent-truncated",
      usage: { input_tokens: 500, output_tokens: THINKING_MIN_MAX_TOKENS },
    });
    expect(maxAttempts).toBe(1);
  });

  it("falls back from between_tools and strict tool 400 rejections, and preserves probe error codes", async () => {
    // 1. between_tools rejected at runtime with 400 mentioning `thinking` -> omit thinking + raise max_tokens floor.
    recordAnthropicCapabilities(ENDPOINT, MODEL, {
      thinking_disabled: false,
      forced_tool_choice: false,
    });
    const bodies: Record<string, unknown>[] = [];
    const btAdapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: async (req) => {
        const body = parseBody(req);
        bodies.push(body);
        if (
          (body.thinking as Record<string, unknown> | undefined)?.type ===
          "between_tools"
        ) {
          return jsonResponse(400, {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "thinking.type 'between_tools' is not supported",
            },
          });
        }
        return jsonResponse(200, {
          type: "message",
          role: "assistant",
          model: MODEL,
          stop_reason: "end_turn",
          content: [{ type: "text", text: '{"ok":true}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });
    await expect(
      btAdapter.execute(
        {
          role: "analysis",
          messages: [
            { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
          ],
          required_capabilities: ["structured_text"],
          input_sha256: "6".repeat(64),
          max_output_tokens: 2048,
        },
        { reasoning: "medium", stream: false },
      ),
    ).resolves.toMatchObject({ kind: "structured", value: { ok: true } });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.thinking).toEqual({ type: "between_tools" });
    expect(bodies[1]).not.toHaveProperty("thinking");
    expect(bodies[1]!.max_tokens).toBe(THINKING_MIN_MAX_TOKENS);
    expect(getAnthropicCapabilities(ENDPOINT, MODEL)?.between_tools).toBe(
      false,
    );

    // 2. strict: true rejected with 400 mentioning `strict` / schema complexity -> strip strict and retry once.
    const strictBodies: Record<string, unknown>[] = [];
    const strictAdapter = new AnthropicMessagesAdapter({
      provider: "anthropic",
      model: MODEL,
      endpoint: ENDPOINT,
      credential: "secret",
      adaptive_thinking: false,
      transport: async (req) => {
        const body = parseBody(req);
        strictBodies.push(body);
        const tools = body.tools as Record<string, unknown>[] | undefined;
        if (tools?.some((t) => t.strict === true)) {
          return jsonResponse(400, {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "tools.0.strict: compiled grammar schema is too complex",
            },
          });
        }
        return jsonResponse(200, {
          type: "message",
          role: "assistant",
          model: MODEL,
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_nostrict",
              name: PROBE_STOP_TOOL.name,
              input: { received: true },
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });
    await expect(
      strictAdapter.execute(
        {
          role: "analysis",
          messages: [
            { role: "user", parts: [{ media_type: "text/plain", text: "go" }] },
          ],
          required_capabilities: ["tool_decision"],
          input_sha256: "7".repeat(64),
          tools: [PROBE_STOP_TOOL],
          max_output_tokens: 256,
        },
        { reasoning: "medium", stream: false },
      ),
    ).resolves.toMatchObject({ kind: "tool", name: PROBE_STOP_TOOL.name });
    expect(strictBodies).toHaveLength(2);
    expect(
      (strictBodies[0]!.tools as Record<string, unknown>[])[0]!.strict,
    ).toBe(true);
    expect(
      (strictBodies[1]!.tools as Record<string, unknown>[])[0],
    ).not.toHaveProperty("strict");
    expect(strictBodies[1]!.tool_choice).toEqual({ type: "auto" });

    // 3. Probe path preserves agent-credentials, agent-network, and agent-timeout classifications.
    await expect(
      probeAnthropicCapabilities(
        { endpoint: ENDPOINT, model_name: MODEL, credential: null },
        async () => {
          throw new Error("should not reach transport");
        },
        PROBE_STOP_TOOL,
        PROBE_TEXT_PAYLOAD,
        64,
      ),
    ).rejects.toMatchObject({ code: "agent-credentials" });

    await expect(
      probeAnthropicCapabilities(
        { endpoint: ENDPOINT, model_name: MODEL, credential: "k" },
        async () => {
          throw new NetworkConnectionError();
        },
        PROBE_STOP_TOOL,
        PROBE_TEXT_PAYLOAD,
        64,
      ),
    ).rejects.toMatchObject({ code: "agent-network", retryable: true });

    await expect(
      probeAnthropicCapabilities(
        { endpoint: ENDPOINT, model_name: MODEL, credential: "k" },
        async () => {
          throw new NetworkHttpError("timeout");
        },
        PROBE_STOP_TOOL,
        PROBE_TEXT_PAYLOAD,
        64,
      ),
    ).rejects.toMatchObject({ code: "agent-timeout", retryable: true });

    // 4. HTTP 403 maps to non-retryable agent-permission with provider error details; 401 stays agent-auth.
    await expect(
      probeAnthropicCapabilities(
        {
          endpoint: ENDPOINT,
          model_name: MODEL,
          credential: "sk-probe-secret-123456",
        },
        async () =>
          jsonResponse(403, {
            type: "error",
            error: {
              type: "permission_error",
              message: "Request not allowed",
            },
          }),
        PROBE_STOP_TOOL,
        PROBE_TEXT_PAYLOAD,
        64,
      ),
    ).rejects.toMatchObject({
      code: "agent-permission",
      retryable: false,
      http_status: 403,
      remote_error_type: "permission_error",
      remote_error_message: "Request not allowed",
    });

    await expect(
      probeAnthropicCapabilities(
        { endpoint: ENDPOINT, model_name: MODEL, credential: "k" },
        async () =>
          jsonResponse(401, {
            type: "error",
            error: {
              type: "authentication_error",
              message: "invalid x-api-key",
            },
          }),
        PROBE_STOP_TOOL,
        PROBE_TEXT_PAYLOAD,
        64,
      ),
    ).rejects.toMatchObject({
      code: "agent-auth",
      retryable: false,
      http_status: 401,
    });
  });
});
