import { expect, it } from "vitest";
import {
  OpenAIChatAdapter,
  OpenAIResponsesAdapter,
} from "../src/agents/openai.js";
import { AnthropicMessagesAdapter } from "../src/agents/anthropic.js";
import { validateAgentCall, type AgentCall } from "../src/agents/protocol.js";
import {
  modelFailureRecord,
  requestBody,
  type AdapterConfig,
} from "../src/agents/common.js";
import { DshAgentRuntime } from "../src/agents/dsh/runtime.js";
import { NetworkConnectionError } from "../src/network/connection.js";

const schema = {
  type: "object",
  additionalProperties: false,
  properties: { value: { anyOf: [{ type: "string" }, { type: "null" }] } },
  required: ["value"],
};
const call: AgentCall = {
  role: "analysis",
  messages: [
    {
      role: "system",
      parts: [
        { media_type: "text/plain", text: "Return structured evidence." },
      ],
    },
    {
      role: "user",
      parts: [
        { media_type: "application/json", text: '{"source":"fixture"}' },
        {
          media_type: "image/png",
          data: Uint8Array.from([1, 2, 3]),
          width: 1,
          height: 1,
        },
      ],
    },
  ],
  required_capabilities: ["structured_text", "image_input"],
  input_sha256: "a".repeat(64),
  response_schema: schema,
  max_output_tokens: 64,
};
const variants = ["chat", "responses", "anthropic"] as const;
it.each(variants)(
  "preserves the bounded Retry-After for a throttled %s model request",
  async (variant) => {
    const adapter = make(variant, {
      provider: variant,
      model: "synthetic",
      endpoint: "http://127.0.0.1:9/v1",
      credential: null,
      transport: async () => ({
        status: 429,
        retry_after_ms: 1234,
        headers: [],
        body: Buffer.from("{}"),
      }),
    });
    await expect(
      adapter.execute(call, { reasoning: "default", stream: false }),
    ).rejects.toMatchObject({
      code: "agent-quota",
      retryable: true,
      retry_after_ms: 1234,
    });
  },
);
it.each(variants)(
  "forwards the in-process dispatch lifecycle through %s without serializing it",
  async (variant) => {
    let dispatched = 0;
    const adapter = make(variant, {
      provider: variant,
      model: "fixture",
      endpoint: "http://model.example.test/v1",
      credential: null,
      transport: async (request) => {
        expect(Buffer.from(request.body).toString()).not.toContain(
          "onDispatched",
        );
        expect(dispatched).toBe(0);
        request.onDispatched?.();
        return {
          status: 200,
          headers: [],
          body: Buffer.from(JSON.stringify(response(variant, { value: "ok" }))),
        };
      },
    });
    const runtime = new DshAgentRuntime([
      {
        role: "analysis",
        provider: variant,
        model: "fixture",
        capabilities: ["structured_text", "image_input"],
        reasoning: "default",
        stream: false,
        context_window_tokens: 1024,
        max_output_tokens: 64,
        adapter,
      },
    ]);
    try {
      await runtime.execute(call, undefined, {
        onDispatched: () => {
          dispatched++;
        },
      });
      expect(dispatched).toBe(1);
    } finally {
      runtime.close();
    }
  },
);
type Variant = (typeof variants)[number];
function make(variant: Variant, config: AdapterConfig) {
  return variant === "chat"
    ? new OpenAIChatAdapter(config)
    : variant === "responses"
      ? new OpenAIResponsesAdapter(config)
      : new AnthropicMessagesAdapter(config);
}
function response(variant: Variant, value: unknown, tool = false) {
  const text = JSON.stringify(value);
  if (variant === "chat")
    return {
      model: "fixture",
      choices: [
        {
          finish_reason: tool ? "tool_calls" : "stop",
          message: tool
            ? {
                tool_calls: [
                  {
                    type: "function",
                    function: { name: "select", arguments: text },
                  },
                ],
              }
            : { content: text },
        },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
    };
  if (variant === "responses")
    return {
      model: "fixture",
      status: "completed",
      output: [
        tool
          ? { type: "function_call", name: "select", arguments: text }
          : { type: "message", content: [{ type: "output_text", text }] },
      ],
      usage: { input_tokens: 2, output_tokens: 3 },
    };
  return {
    model: "fixture",
    content: [
      tool
        ? { type: "tool_use", name: "select", input: value }
        : { type: "text", text },
    ],
    stop_reason: tool ? "tool_use" : "end_turn",
    usage: { input_tokens: 2, output_tokens: 3 },
  };
}
function config(
  variant: Variant,
  value: unknown,
  inspect: (
    body: Record<string, unknown>,
    headers: Record<string, string>,
  ) => void,
  tool = false,
): AdapterConfig {
  return {
    provider: variant,
    model: "fixture",
    endpoint: "https://model.example.test/v1",
    credential: "synthetic-key",
    transport: async (request) => {
      expect(request.method).toBe("POST");
      const isStream = request.headers.some(
        ([k, v]) => k === "accept" && v === "text/event-stream",
      );
      expect(request.timeout_ms).toBe(isStream ? 120_000 : 600_000);
      inspect(
        JSON.parse(Buffer.from(request.body).toString()) as Record<
          string,
          unknown
        >,
        Object.fromEntries(request.headers),
      );
      return {
        status: 200,
        headers: [],
        body: Buffer.from(JSON.stringify(response(variant, value, tool))),
      };
    },
  };
}
it.each(variants)(
  "encodes %s schema, image, instruction, token budget and authentication in native wire fields",
  async (variant) => {
    validateAgentCall(call);
    const adapter = make(
      variant,
      config(variant, { value: null }, (body, headers) => {
        expect(body).not.toHaveProperty("response_schema");
        expect(body).not.toHaveProperty("input_sha256");
        expect(body).toHaveProperty("model", "fixture");
        const plain = {
          type: variant === "responses" ? "input_text" : "text",
          text: '{"source":"fixture"}',
        };
        if (variant === "anthropic") {
          expect(headers).toMatchObject({
            "x-api-key": "synthetic-key",
            "anthropic-version": "2023-06-01",
          });
          expect(headers).not.toHaveProperty("authorization");
          expect(body).toMatchObject({
            max_tokens: 64,
            output_config: {
              effort: "high",
              format: { type: "json_schema", schema },
            },
          });
          // Cache breakpoints close the system prompt and the newest user turn.
          expect(body.system).toEqual([
            {
              type: "text",
              text: "Return structured evidence.",
              cache_control: { type: "ephemeral" },
            },
          ]);
          expect(body.messages).toEqual([
            {
              role: "user",
              content: [
                plain,
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "AQID",
                  },
                  cache_control: { type: "ephemeral" },
                },
              ],
            },
          ]);
        } else {
          expect(headers.authorization).toBe("Bearer synthetic-key");
          expect(headers).not.toHaveProperty("x-api-key");
          const content = [
            plain,
            variant === "chat"
              ? {
                  type: "image_url",
                  image_url: { url: "data:image/png;base64,AQID" },
                }
              : {
                  type: "input_image",
                  image_url: "data:image/png;base64,AQID",
                },
          ];
          expect(body[variant === "chat" ? "messages" : "input"]).toEqual([
            {
              role: "system",
              content: [
                {
                  type: variant === "chat" ? "text" : "input_text",
                  text: "Return structured evidence.",
                },
              ],
            },
            { role: "user", content },
          ]);
          if (variant === "chat")
            expect(body).toMatchObject({
              max_completion_tokens: 64,
              reasoning_effort: "high",
              response_format: {
                type: "json_schema",
                json_schema: { strict: true, schema },
              },
            });
          else
            expect(body).toMatchObject({
              max_output_tokens: 64,
              reasoning: { effort: "high" },
              text: { format: { type: "json_schema", strict: true, schema } },
            });
        }
      }),
    );
    await expect(
      adapter.execute(call, { reasoning: "high", stream: false }),
    ).resolves.toMatchObject({
      value: { value: null },
      provenance: { usage: { input_tokens: 2, output_tokens: 3 } },
    });
  },
);
it.each(variants)(
  "encodes %s tool declaration and rejects an invalid anyOf result",
  async (variant) => {
    const { response_schema: parameters, ...base } = call;
    const tool = {
      name: "select",
      description: "Select evidence",
      parameters: parameters!,
    };
    const toolCall = {
      ...base,
      tools: [tool],
      required_capabilities: ["tool_decision" as const],
    };
    validateAgentCall(toolCall);
    const adapter = make(
      variant,
      config(
        variant,
        { value: "chosen" },
        (body) => {
          expect(body.tools).toEqual(
            variant === "chat"
              ? [{ type: "function", function: { ...tool, strict: true } }]
              : variant === "responses"
                ? [{ type: "function", ...tool, strict: true }]
                : [
                    {
                      name: tool.name,
                      description: tool.description,
                      input_schema: schema,
                      cache_control: { type: "ephemeral" },
                    },
                  ],
          );
          expect(body.tool_choice).toEqual(
            variant === "anthropic" ? { type: "any" } : "required",
          );
        },
        true,
      ),
    );
    await expect(
      adapter.execute(toolCall, { reasoning: "default", stream: false }),
    ).resolves.toMatchObject({
      kind: "tool",
      name: "select",
      arguments: { value: "chosen" },
    });
    const invalid = make(
      variant,
      config(variant, { value: 5 }, () => {}),
    );
    await expect(
      invalid.execute(call, { reasoning: "default", stream: false }),
    ).rejects.toMatchObject({ code: "agent-structured-response" });
  },
);
it("validates constraints alongside anyOf and rejects an open nested object", async () => {
  const constrained = {
    ...schema,
    properties: {
      value: { anyOf: [{ type: "string" }, { type: "null" }], enum: [null] },
    },
  };
  const c = { ...call, response_schema: constrained };
  validateAgentCall(c);
  await expect(
    make(
      "chat",
      config("chat", { value: "forbidden" }, () => {}),
    ).execute(c, { reasoning: "default", stream: false }),
  ).rejects.toMatchObject({ code: "agent-structured-response" });
  expect(() =>
    validateAgentCall({
      ...call,
      response_schema: {
        ...schema,
        properties: {
          value: { anyOf: [{ type: "object" }, { type: "null" }] },
        },
      },
    }),
  ).toThrow();
});
it("accepts native Chat nullable usage chunks and Responses completion without a DONE marker", async () => {
  for (const variant of ["chat", "responses"] as const) {
    const events =
      variant === "chat"
        ? [
            {
              model: "fixture",
              choices: [
                {
                  index: 0,
                  delta: { content: '{"value":null}' },
                  finish_reason: null,
                },
              ],
              usage: null,
            },
            {
              model: "fixture",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: null,
            },
            {
              model: "fixture",
              choices: [],
              usage: { prompt_tokens: 2, completion_tokens: 3 },
            },
          ]
        : [
            {
              type: "response.completed",
              response: response("responses", { value: null }),
            },
          ];
    const adapter = make(variant, {
      ...config(variant, {}, () => {}),
      transport: async ({ body }) => {
        if (variant === "chat")
          expect(JSON.parse(Buffer.from(body).toString())).toMatchObject({
            stream: true,
            stream_options: { include_usage: true },
          });
        return {
          status: 200,
          headers: [],
          body: Buffer.from(
            events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") +
              (variant === "chat" ? "data: [DONE]\n\n" : ""),
          ),
        };
      },
    });
    await expect(
      adapter.execute(call, { reasoning: "default", stream: true }),
    ).resolves.toMatchObject({
      value: { value: null },
      provenance: { usage: { input_tokens: 2, output_tokens: 3 } },
    });
  }
});

it("omits optional output limits for fixed-input OpenAI analysis", () => {
  const unlimited = { ...call };
  delete unlimited.max_output_tokens;
  validateAgentCall(unlimited);
  expect(requestBody(unlimited, "openai-responses")).not.toHaveProperty(
    "max_output_tokens",
  );
  expect(requestBody(unlimited, "openai-chat")).not.toHaveProperty(
    "max_completion_tokens",
  );
  expect(requestBody(unlimited, "anthropic")).toHaveProperty(
    "max_tokens",
    16384,
  );
  expect(() => validateAgentCall({ ...unlimited, role: "browser" })).toThrow();
});

it("classifies HTTP errors, connection drops, response.failed, and SSE errors with structured fields only", async () => {
  const http502 = make("responses", {
    provider: "responses",
    model: "fixture",
    endpoint: "http://127.0.0.1:9/v1",
    credential: null,
    transport: async () => ({
      status: 502,
      retry_after_ms: 12_000,
      headers: [["x-secret-header", "DO_NOT_RECORD"]],
      body: Buffer.from(
        JSON.stringify({
          error: {
            type: "server_error",
            code: "bad_gateway",
            message: "PRIVATE_UPSTREAM_BODY",
          },
        }),
      ),
    }),
  });
  const err502 = await http502
    .execute(call, { reasoning: "default", stream: false })
    .catch((e: unknown) => e);
  expect(err502).toMatchObject({
    code: "agent-remote",
    retryable: true,
    http_status: 502,
    remote_error_type: "server_error",
    remote_error_code: "bad_gateway",
    retry_after_ms: 12_000,
  });
  const record502 = modelFailureRecord(err502, 2345);
  expect(record502).toEqual({
    code: "agent-remote",
    retryable: true,
    http_status: 502,
    remote_error_type: "server_error",
    remote_error_code: "bad_gateway",
    retry_after_ms: 12_000,
    elapsed_ms: 2345,
  });
  expect(JSON.stringify(record502)).not.toMatch(
    /PRIVATE_UPSTREAM_BODY|DO_NOT_RECORD/u,
  );

  // HTTP 400 is non-retryable and retains http_status + remote error type/code.
  const http400 = make("chat", {
    provider: "chat",
    model: "fixture",
    endpoint: "http://127.0.0.1:9/v1",
    credential: null,
    transport: async () => ({
      status: 400,
      headers: [],
      body: Buffer.from(
        JSON.stringify({
          error: { type: "invalid_request_error", code: "invalid_param" },
        }),
      ),
    }),
  });
  await expect(
    http400.execute(call, { reasoning: "default", stream: false }),
  ).rejects.toMatchObject({
    code: "agent-request",
    retryable: false,
    http_status: 400,
    remote_error_type: "invalid_request_error",
    remote_error_code: "invalid_param",
  });

  // HTTP 403 is non-retryable agent-permission with redacted provider message; 401 remains agent-auth.
  const secretKey = "sk-test-secret-value-987654";
  const http403 = make("chat", {
    provider: "chat",
    model: "fixture",
    endpoint: "https://api.example/v1",
    credential: secretKey,
    transport: async () => ({
      status: 403,
      headers: [],
      body: Buffer.from(
        JSON.stringify({
          type: "error",
          error: {
            type: "permission_error",
            message: `Request not allowed for ${secretKey}`,
          },
        }),
      ),
    }),
  });
  const err403 = await http403
    .execute(call, { reasoning: "default", stream: false })
    .catch((e: unknown) => e);
  expect(err403).toMatchObject({
    code: "agent-permission",
    retryable: false,
    http_status: 403,
    remote_error_type: "permission_error",
    remote_error_message: "Request not allowed for [redacted]",
  });
  expect(JSON.stringify(modelFailureRecord(err403, 12))).not.toContain(
    "Request not allowed",
  );

  const http401 = make("chat", {
    provider: "chat",
    model: "fixture",
    endpoint: "https://api.example/v1",
    credential: secretKey,
    transport: async () => ({
      status: 401,
      headers: [],
      body: Buffer.from(
        JSON.stringify({
          type: "error",
          error: { type: "authentication_error", message: "invalid api key" },
        }),
      ),
    }),
  });
  await expect(
    http401.execute(call, { reasoning: "default", stream: false }),
  ).rejects.toMatchObject({
    code: "agent-auth",
    retryable: false,
    http_status: 401,
  });

  // TCP connection failure becomes retryable agent-network without http_status.
  const connDrop = make("responses", {
    provider: "responses",
    model: "fixture",
    endpoint: "http://127.0.0.1:9/v1",
    credential: null,
    transport: async () => {
      throw new NetworkConnectionError();
    },
  });
  const connErr = await connDrop
    .execute(call, { reasoning: "default", stream: true })
    .catch((e: unknown) => e);
  expect(connErr).toMatchObject({
    code: "agent-network",
    retryable: true,
    http_status: undefined,
  });

  // OpenAI Responses SSE response.failed is retryable and captures error code.
  const sseFailed = make("responses", {
    provider: "responses",
    model: "fixture",
    endpoint: "http://127.0.0.1:9/v1",
    credential: null,
    transport: async () => ({
      status: 200,
      headers: [],
      body: Buffer.from(
        `data: ${JSON.stringify({
          type: "response.failed",
          response: {
            status: "failed",
            error: { code: "server_error", message: "SECRET_FAILED_BODY" },
          },
        })}\n\n`,
      ),
    }),
  });
  const errFailed = await sseFailed
    .execute(call, { reasoning: "default", stream: true })
    .catch((e: unknown) => e);
  expect(errFailed).toMatchObject({
    code: "agent-remote",
    retryable: true,
    http_status: 200,
    remote_error_code: "server_error",
  });
  expect(JSON.stringify(modelFailureRecord(errFailed, 100))).not.toContain(
    "SECRET_FAILED_BODY",
  );

  // OpenAI Responses SSE error differentiates retryable server/rate-limit vs non-retryable client errors.
  for (const [payload, expectedRetryable, expectedCode] of [
    [{ type: "error", code: "server_error" }, true, "server_error"],
    [
      {
        type: "error",
        error: { type: "rate_limit_error", code: "rate_limit_exceeded" },
      },
      true,
      "rate_limit_exceeded",
    ],
    [
      { type: "error", code: "invalid_request_error" },
      false,
      "invalid_request_error",
    ],
    [
      { type: "error", code: "insufficient_quota" },
      false,
      "insufficient_quota",
    ],
    [{ type: "error" }, false, undefined],
  ] as const) {
    const adapter = make("responses", {
      provider: "responses",
      model: "fixture",
      endpoint: "http://127.0.0.1:9/v1",
      credential: null,
      transport: async () => ({
        status: 200,
        headers: [],
        body: Buffer.from(`data: ${JSON.stringify(payload)}\n\n`),
      }),
    });
    await expect(
      adapter.execute(call, { reasoning: "default", stream: true }),
    ).rejects.toMatchObject({
      code: "agent-remote",
      retryable: expectedRetryable,
      http_status: 200,
      remote_error_code: expectedCode,
    });
  }

  // OpenAI Chat SSE error chunk carries structured error fields and retryability.
  const chatSseErr = make("chat", {
    provider: "chat",
    model: "fixture",
    endpoint: "http://127.0.0.1:9/v1",
    credential: null,
    transport: async () => ({
      status: 200,
      headers: [],
      body: Buffer.from(
        `data: ${JSON.stringify({
          error: { type: "server_error", code: "upstream_timeout" },
        })}\n\ndata: [DONE]\n\n`,
      ),
    }),
  });
  await expect(
    chatSseErr.execute(call, { reasoning: "default", stream: true }),
  ).rejects.toMatchObject({
    code: "agent-remote",
    retryable: true,
    http_status: 200,
    remote_error_type: "server_error",
    remote_error_code: "upstream_timeout",
  });

  // Anthropic SSE error distinguishes overloaded_error (retryable) vs invalid_request_error (non-retryable).
  for (const [errorType, expectedRetryable] of [
    ["overloaded_error", true],
    ["rate_limit_error", true],
    ["invalid_request_error", false],
  ] as const) {
    const adapter = make("anthropic", {
      provider: "anthropic",
      model: "fixture",
      endpoint: "http://127.0.0.1:9/v1",
      credential: null,
      transport: async () => ({
        status: 200,
        headers: [],
        body: Buffer.from(
          `data: ${JSON.stringify({
            type: "error",
            error: { type: errorType, message: "PRIVATE_ANTHROPIC_MSG" },
          })}\n\n`,
        ),
      }),
    });
    await expect(
      adapter.execute(call, { reasoning: "default", stream: true }),
    ).rejects.toMatchObject({
      code: "agent-remote",
      retryable: expectedRetryable,
      http_status: 200,
      remote_error_type: errorType,
    });
  }
});
