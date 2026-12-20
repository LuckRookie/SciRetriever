import { createHash } from "node:crypto";
import { NetworkConnectionError } from "../network/connection.js";
import { isProxyUnavailable } from "../network/egress.js";
import { NetworkHttpError } from "../network/http.js";
import type { AgentModelFailureRecord } from "./capability.js";
import {
  AgentFailure,
  failWithUsage,
  type AgentCall,
  type AgentCallLifecycle,
  type AgentUsage,
  type AgentResult,
  type AgentTransport,
  type AgentTransportResponse,
} from "./protocol.js";
import {
  modelRequestFromAgentCall,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCall,
  type ModelContinuation,
  type ModelAssistantMessage,
} from "./model-protocol.js";
import {
  canonicalJsonBytes,
  parseStrictJsonObject,
} from "@sciretriever/contracts";

export interface AdapterConfig {
  readonly provider: string;
  readonly model: string;
  readonly endpoint: string;
  readonly credential: string | null;
  /** Resolve a fresh secret immediately before each request dispatch. */
  readonly credentialProvider?: () => Promise<string | null>;
  readonly transport: AgentTransport;
  readonly maxResponseBytes?: number;
  readonly adaptive_thinking?: boolean;
}

export type AgentWireProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic";

/** Anthropic requires the API version header on every request. */
export const ANTHROPIC_API_VERSION_HEADER = [
  "anthropic-version",
  "2023-06-01",
] as const;

/**
 * The single protocol-derived credential header. A configuration probe and the
 * production adapter must never disagree about which header carries the key:
 * Anthropic authenticates with `x-api-key`, the OpenAI protocols with a bearer
 * `authorization` header.
 */
export function credentialHeader(
  protocol: AgentWireProtocol,
  credential: string,
): readonly [string, string] {
  switch (protocol) {
    case "anthropic":
      return ["x-api-key", credential];
    case "openai-chat":
    case "openai-responses":
      return ["authorization", `Bearer ${credential}`];
    default: {
      // A new wire protocol has to decide its credential header explicitly: silently
      // inheriting the bearer form would send the key to an unverified destination.
      const exhaustive: never = protocol;
      throw new AgentFailure(
        `agent-protocol-unsupported:${String(exhaustive)}`,
      );
    }
  }
}
export function requestBody(
  call: AgentCall,
  protocol: AgentWireProtocol,
): Record<string, unknown> {
  return modelRequestBody(modelRequestFromAgentCall(call), protocol);
}

export function modelRequestBody(
  call: ModelRequest,
  protocol: AgentWireProtocol,
): Record<string, unknown> {
  const chatImages: Record<string, unknown>[] = [];
  const messages = call.messages.flatMap(
    (message, messageIndex): Record<string, unknown>[] => {
      const content = message.parts.map((part) => {
        if ("text" in part)
          return {
            type:
              protocol === "openai-responses"
                ? message.role === "assistant"
                  ? "output_text"
                  : "input_text"
                : "text",
            text: part.text,
            ...(protocol === "anthropic" && part.cache_control === "ephemeral"
              ? { cache_control: { type: "ephemeral" } }
              : {}),
          };
        if (!("data" in part)) throw new AgentFailure("agent-input");
        const encoded = Buffer.from(part.data).toString("base64");
        if (protocol === "anthropic")
          return {
            type: "image",
            source: {
              type: "base64",
              media_type: part.media_type,
              data: encoded,
            },
          };
        const url = `data:${part.media_type};base64,${encoded}`;
        return protocol === "openai-responses"
          ? { type: "input_image", image_url: url }
          : { type: "image_url", image_url: { url } };
      });
      if (message.role === "tool") {
        const status = {
          type: protocol === "openai-responses" ? "input_text" : "text",
          text: JSON.stringify({ status: message.status }),
        };
        if (protocol === "anthropic")
          return [
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: message.tool_call_id,
                  is_error: message.status !== "success",
                  content: [status, ...content],
                },
              ],
            },
          ];
        if (protocol === "openai-responses")
          return [
            {
              type: "function_call_output",
              call_id: message.tool_call_id,
              output: [status, ...content],
            },
          ];
        // Chat tool messages accept text only. Images stay attached to an explicit
        // user message tied to this tool result, rather than being dropped.
        const texts = content.filter((part) => "text" in part);
        const images = content.filter((part) => part.type !== "text");
        if (images.length)
          chatImages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: `Images returned by tool call ${message.tool_call_id}`,
              },
              ...images,
            ],
          });
        const finishedBatch = call.messages[messageIndex + 1]?.role !== "tool";
        return [
          {
            role: "tool",
            tool_call_id: message.tool_call_id,
            content: JSON.stringify({
              status: message.status,
              content: texts.map((part) => part.text),
            }),
          },
          ...(finishedBatch ? chatImages.splice(0) : []),
        ];
      }
      const calls =
        message.role === "assistant" ? (message.tool_calls ?? []) : [];
      const replay =
        message.role === "assistant" ? message.continuation?.opaque : undefined;
      if (protocol === "openai-responses")
        return replay?.items
          ? (replay.items as Record<string, unknown>[])
          : [
              ...(content.length ? [{ role: message.role, content }] : []),
              ...calls.map((call) => ({
                type: "function_call",
                call_id: call.id,
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              })),
            ];
      if (protocol === "anthropic")
        return [
          {
            role: message.role,
            content: replay?.blocks ?? [
              ...content,
              ...calls.map((call) => ({
                type: "tool_use",
                id: call.id,
                name: call.name,
                input: call.arguments,
              })),
            ],
          },
        ];
      return [
        {
          role: message.role,
          ...(replay?.reasoning_content !== undefined
            ? { reasoning_content: replay.reasoning_content }
            : {}),
          content: content.length ? content : null,
          ...(calls.length
            ? {
                tool_calls: calls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                  },
                })),
              }
            : {}),
        },
      ];
    },
  );
  const schema = call.response_schema;
  if (protocol === "anthropic") {
    const turns: Record<string, unknown>[] = [];
    for (const message of messages.filter((m) => m.role !== "system")) {
      const previous = turns.at(-1);
      if (
        previous &&
        previous.role === message.role &&
        Array.isArray(previous.content) &&
        Array.isArray(message.content)
      )
        previous.content.push(...message.content);
      else turns.push(message);
    }
    // Messages caches nothing without breakpoints; mark the system prompt, the
    // last tool and the newest user turn, as DSH's Anthropic route does.
    const cached = (blocks: unknown[]) =>
      blocks.map((block, index) =>
        index === blocks.length - 1
          ? { ...(block as object), cache_control: { type: "ephemeral" } }
          : block,
      );
    const last = turns.at(-1);
    if (last?.role === "user" && Array.isArray(last.content))
      turns[turns.length - 1] = { ...last, content: cached(last.content) };
    return {
      messages: turns,
      ...(messages.some((m) => m.role === "system")
        ? {
            system: cached(
              messages
                .filter((m) => m.role === "system")
                .flatMap((m) => m.content as unknown[]),
            ),
          }
        : {}),
      // Messages requires max_tokens; this protocol default is not a publication budget.
      max_tokens: call.max_output_tokens ?? 16384,
      ...(schema
        ? { output_config: { format: { type: "json_schema", schema } } }
        : {}),
      ...(call.tools?.length
        ? {
            tools: cached(
              call.tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.parameters,
              })),
            ),
            tool_choice: {
              type:
                call.tool_choice === "required"
                  ? "any"
                  : (call.tool_choice ?? "auto"),
            },
          }
        : {}),
    };
  }
  const format = {
    type: "json_schema",
    name: "sciretriever_structured_result",
    strict: true,
    schema,
  };
  return {
    ...(protocol === "openai-responses"
      ? {
          input: messages,
          ...(call.max_output_tokens === undefined
            ? {}
            : { max_output_tokens: call.max_output_tokens }),
        }
      : {
          messages,
          ...(call.max_output_tokens === undefined
            ? {}
            : { max_completion_tokens: call.max_output_tokens }),
        }),
    ...(schema
      ? protocol === "openai-responses"
        ? { text: { format } }
        : {
            response_format: {
              type: "json_schema",
              json_schema: { name: format.name, strict: true, schema },
            },
          }
      : {}),
    ...(call.tools?.length
      ? {
          tools: call.tools.map((t) =>
            protocol === "openai-responses"
              ? { type: "function", ...t, strict: true }
              : { type: "function", function: { ...t, strict: true } },
          ),
          tool_choice: call.tool_choice ?? "auto",
        }
      : {}),
  };
}

/** Bounded identifier-like error token; never retains free-form response bodies. */
function remoteErrorToken(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value))
    return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9._:/-]{1,128}$/u.test(trimmed) ? trimmed : undefined;
}

/** Extract only bounded type/code identifiers from a remote error payload or SSE event. */
export function extractRemoteError(payload: unknown): {
  readonly remote_error_type?: string;
  readonly remote_error_code?: string;
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return {};
  const record = payload as Record<string, unknown>;
  const nestedResponse =
    record.response &&
    typeof record.response === "object" &&
    !Array.isArray(record.response)
      ? (record.response as Record<string, unknown>)
      : undefined;
  const nestedError =
    record.error &&
    typeof record.error === "object" &&
    !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : nestedResponse?.error &&
          typeof nestedResponse.error === "object" &&
          !Array.isArray(nestedResponse.error)
        ? (nestedResponse.error as Record<string, unknown>)
        : undefined;
  const topType =
    record.type === "error" || record.type === "response.failed"
      ? undefined
      : remoteErrorToken(record.type);
  const remoteType = remoteErrorToken(nestedError?.type) ?? topType;
  const remoteCode =
    remoteErrorToken(nestedError?.code) ?? remoteErrorToken(record.code);
  return {
    ...(remoteType === undefined ? {} : { remote_error_type: remoteType }),
    ...(remoteCode === undefined ? {} : { remote_error_code: remoteCode }),
  };
}

const NON_RETRYABLE_REMOTE_TOKENS = new Set([
  "insufficient_quota",
  "billing_hard_limit_reached",
  "invalid_request_error",
  "invalid_request",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "context_length_exceeded",
  "content_policy_violation",
  "model_not_found",
  "invalid_api_key",
]);

const RETRYABLE_REMOTE_TOKEN_RE =
  /^(?:5\d{2}|429|server_error|internal_error|internal_server_error|api_error|service_unavailable|unavailable|overloaded|overloaded_error|bad_gateway|gateway_timeout|upstream_error|upstream_timeout|timeout|request_timeout|connection_error|temporarily_unavailable|model_overloaded|capacity_exceeded|engine_overloaded|rate_limit_exceeded|rate_limit_error|rate_limited|too_many_requests|throttled)$|(?:^|[_-])(?:server_error|internal_error|api_error|overloaded|unavailable|bad_gateway|gateway_timeout|upstream|timeout|rate_limit|too_many_requests|throttl)/u;

/** Classify whether an SSE error's structured code/type indicates transient server or rate-limit failure. */
export function isRetryableRemoteError(remote: {
  readonly remote_error_type?: string;
  readonly remote_error_code?: string;
}): boolean {
  const tokens = [remote.remote_error_code, remote.remote_error_type]
    .filter((value): value is string => value !== undefined)
    .map((value) => value.toLowerCase());
  if (!tokens.length) return false;
  if (tokens.some((token) => NON_RETRYABLE_REMOTE_TOKENS.has(token)))
    return false;
  return tokens.some((token) => RETRYABLE_REMOTE_TOKEN_RE.test(token));
}

/** Structured diagnostic record persisted in `agent_session_events` on model failure; never includes bodies or headers. */
export function modelFailureRecord(
  error: unknown,
  elapsedMs: number,
): AgentModelFailureRecord {
  const failure = error instanceof AgentFailure ? error : undefined;
  return {
    code: failure?.code ?? "agent-execution",
    retryable: failure?.retryable ?? false,
    http_status: failure?.http_status ?? null,
    remote_error_type: failure?.remote_error_type ?? null,
    remote_error_code: failure?.remote_error_code ?? null,
    retry_after_ms: failure?.retry_after_ms ?? null,
    elapsed_ms: Math.max(0, Math.round(elapsedMs)),
  };
}

function responseRemoteError(response: AgentTransportResponse): {
  readonly remote_error_type?: string;
  readonly remote_error_code?: string;
} {
  if (!response.body.byteLength) return {};
  try {
    const parsed = parseStrictJsonObject(
      new TextDecoder("utf-8", { fatal: true }).decode(response.body),
    );
    return extractRemoteError(parsed);
  } catch {
    return {};
  }
}

export async function post(
  config: AdapterConfig,
  call: Pick<AgentCall, "role" | "cache_key">,
  body: Record<string, unknown>,
  stream: boolean,
  signal?: AbortSignal,
  protocol: AgentWireProtocol = "openai-chat",
  lifecycle?: AgentCallLifecycle,
): Promise<AgentTransportResponse> {
  const endpoint = new URL(config.endpoint);
  const credential = config.credentialProvider
    ? await config.credentialProvider()
    : config.credential;
  if (
    (endpoint.protocol === "http:" && credential !== null) ||
    (endpoint.protocol === "https:" && !credential)
  )
    throw new AgentFailure("agent-credentials");
  let encoded: Uint8Array;
  try {
    encoded = new TextEncoder().encode(JSON.stringify(body));
  } catch {
    throw new AgentFailure("agent-input");
  }
  if (encoded.byteLength > 4_194_304)
    throw new AgentFailure("agent-request-limit");
  const response = await config
    .transport({
      endpoint: config.endpoint,
      method: "POST",
      timeout_ms: stream ? 120_000 : 600_000,
      ...(stream ? { timeout_mode: "idle" as const } : {}),
      headers: [
        ["content-type", "application/json"],
        ...(protocol === "anthropic" ? [ANTHROPIC_API_VERSION_HEADER] : []),
        ...(credential === null
          ? []
          : [credentialHeader(protocol, credential)]),
        ["accept", stream ? "text/event-stream" : "application/json"],
        // Conversation affinity, as DSH's OpenAI Responses adapter sends it.
        ...(call.cache_key !== undefined && protocol !== "anthropic"
          ? [
              ["session_id", call.cache_key] as [string, string],
              ["x-client-request-id", call.cache_key] as [string, string],
            ]
          : []),
      ],
      body: encoded,
      ...(lifecycle ? { onDispatched: lifecycle.onDispatched } : {}),
      ...(signal ? { signal } : {}),
    })
    .catch((error: unknown) => {
      if (isProxyUnavailable(error))
        throw new AgentFailure("proxy-unavailable", true, { cause: error });
      if (error instanceof NetworkConnectionError)
        throw new AgentFailure("agent-network", true, { cause: error });
      if (error instanceof NetworkHttpError)
        throw new AgentFailure(
          error.reason === "timeout" ? "agent-timeout" : "agent-network",
          ["timeout", "request-failed", "response-incomplete"].includes(
            error.reason,
          ),
          {
            cause: error,
            ...(error.retry_after_ms === undefined
              ? {}
              : { retry_after_ms: error.retry_after_ms }),
          },
        );
      throw error;
    });
  if (response.body.byteLength > (config.maxResponseBytes ?? 4_194_304))
    throw new AgentFailure("agent-response-limit");
  if (response.status < 200 || response.status > 299) {
    const remote = responseRemoteError(response);
    const details = {
      http_status: response.status,
      ...(response.retry_after_ms === undefined
        ? {}
        : { retry_after_ms: response.retry_after_ms }),
      ...remote,
    };
    if (response.status === 401 || response.status === 403)
      throw new AgentFailure("agent-auth", false, details);
    if (response.status === 429)
      throw new AgentFailure("agent-quota", true, details);
    throw new AgentFailure(
      response.status >= 500 ? "agent-remote" : "agent-request",
      response.status >= 500,
      details,
    );
  }
  return response;
}

export function parseJson(
  response: AgentTransportResponse,
): Record<string, unknown> {
  let value: unknown;
  try {
    value = parseStrictJsonObject(
      new TextDecoder("utf-8", { fatal: true }).decode(response.body),
    );
  } catch {
    throw new AgentFailure("agent-protocol");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new AgentFailure("agent-protocol");
  return value as Record<string, unknown>;
}

export function sseEvents(
  response: AgentTransportResponse,
  requireDone: boolean | "optional" = true,
): readonly Record<string, unknown>[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(response.body);
  } catch {
    throw new AgentFailure("agent-truncated");
  }
  if (!text.endsWith("\n") && !text.endsWith("\r"))
    throw new AgentFailure("agent-truncated");
  const events: Record<string, unknown>[] = [];
  let sawDone = false;
  let doneCount = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      doneCount += 1;
      if (sawDone) throw new AgentFailure("agent-protocol");
      sawDone = true;
      continue;
    }
    if (!data) continue;
    if (sawDone) throw new AgentFailure("agent-protocol");
    let value: unknown;
    try {
      value = parseStrictJsonObject(data);
    } catch {
      throw new AgentFailure("agent-protocol");
    }
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new AgentFailure("agent-protocol");
    events.push(value as Record<string, unknown>);
  }
  if (
    (requireDone === true && (doneCount !== 1 || !sawDone)) ||
    (requireDone === false && doneCount > 0) ||
    events.length === 0
  )
    throw new AgentFailure("agent-truncated");
  return events;
}

/**
 * Opaque cache routing key for one conversation or call family: a digest, so
 * internal session identifiers never leave the process.
 */
export function promptCacheKey(scope: string): string {
  return `sr-${createHash("sha256").update(`sciretriever-cache:${scope}`).digest("hex").slice(0, 40)}`;
}
/** DSH token usage: uncached input apart from cache reads and writes. */
export function harnessUsage(value: AgentUsage) {
  const read = value.cached_input_tokens ?? 0,
    written = value.cache_write_tokens ?? 0;
  return {
    inputTokens: value.input_tokens - read - written,
    outputTokens: value.output_tokens,
    totalTokens: value.input_tokens + value.output_tokens,
    ...(value.cached_input_tokens === undefined
      ? {}
      : { cacheReadTokens: value.cached_input_tokens }),
    ...(value.cache_write_tokens === undefined
      ? {}
      : { cacheWriteTokens: value.cache_write_tokens }),
    ...(value.reasoning_tokens === undefined
      ? {}
      : { reasoningTokens: value.reasoning_tokens }),
  };
}
export function usage(value: unknown): AgentUsage {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new AgentFailure("agent-response");
  const record = value as Record<string, unknown>;
  const count = (key: string) =>
    Number.isSafeInteger(record[key]) && (record[key] as number) >= 0;
  const optional = [
    "cached_input_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
  ] as const;
  if (
    !count("input_tokens") ||
    !count("output_tokens") ||
    optional.some((key) => record[key] !== undefined && !count(key)) ||
    ((record.cached_input_tokens as number | undefined) ?? 0) +
      ((record.cache_write_tokens as number | undefined) ?? 0) >
      (record.input_tokens as number)
  )
    throw new AgentFailure("agent-response");
  return {
    input_tokens: record.input_tokens as number,
    output_tokens: record.output_tokens as number,
    ...Object.fromEntries(
      optional
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, record[key] as number]),
    ),
  };
}

export function resultText(
  provider: string,
  model: string,
  text: string,
  tokenUsage: AgentUsage,
  schema?: Record<string, unknown>,
): AgentResult {
  if (!text || text.length > 4_194_304)
    failWithUsage("agent-result-limit", tokenUsage);
  let value: unknown;
  try {
    value = parseStrictJsonObject(text);
  } catch {
    failWithUsage("agent-structured-response", tokenUsage);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    failWithUsage("agent-structured-response", tokenUsage);
  if (schema && !matchesSchema(value, schema))
    failWithUsage("agent-structured-response", tokenUsage);
  return {
    kind: "structured",
    value: value as Record<string, unknown>,
    provenance: { provider, model, usage: tokenUsage },
  };
}

export function toolResult(
  provider: string,
  model: string,
  name: string,
  argumentsText: string,
  tokenUsage: AgentUsage,
  schema?: Record<string, unknown>,
): AgentResult {
  let value: unknown;
  try {
    value = parseStrictJsonObject(argumentsText);
  } catch {
    throw new AgentFailure("agent-tool");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new AgentFailure("agent-tool");
  if (schema && !matchesSchema(value, schema))
    throw new AgentFailure("agent-tool");
  return {
    kind: "tool",
    name,
    arguments: value as Record<string, unknown>,
    provenance: { provider, model, usage: tokenUsage },
  };
}

export function matchesSchema(
  value: unknown,
  schema: Record<string, unknown>,
  depth = 0,
): boolean {
  if (depth > 64) return false;
  if (
    schema.enum !== undefined &&
    (!Array.isArray(schema.enum) ||
      !schema.enum.some(
        (item) => JSON.stringify(item) === JSON.stringify(value),
      ))
  )
    return false;
  if (schema.anyOf !== undefined) {
    if (
      !Array.isArray(schema.anyOf) ||
      !schema.anyOf.some(
        (branch) =>
          branch &&
          typeof branch === "object" &&
          !Array.isArray(branch) &&
          matchesSchema(value, branch as Record<string, unknown>, depth + 1),
      )
    )
      return false;
    if (schema.type === undefined) return true;
  }
  if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return false;
    const record = value as Record<string, unknown>;
    const properties =
      schema.properties &&
      typeof schema.properties === "object" &&
      !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (required.some((key) => typeof key !== "string" || !(key in record)))
      return false;
    if (
      schema.additionalProperties === false &&
      Object.keys(record).some((key) => !(key in properties))
    )
      return false;
    return Object.entries(record).every(
      ([key, item]) =>
        properties[key] === undefined ||
        (properties[key] !== null &&
          typeof properties[key] === "object" &&
          !Array.isArray(properties[key]) &&
          matchesSchema(
            item,
            properties[key] as Record<string, unknown>,
            depth + 1,
          )),
    );
  }
  if (schema.type === "array")
    return (
      Array.isArray(value) &&
      (schema.items === undefined ||
        (schema.items !== null &&
          typeof schema.items === "object" &&
          !Array.isArray(schema.items) &&
          value.every((item) =>
            matchesSchema(
              item,
              schema.items as Record<string, unknown>,
              depth + 1,
            ),
          )))
    );
  if (schema.type === "string") return typeof value === "string";
  if (schema.type === "number")
    return typeof value === "number" && Number.isFinite(value);
  if (schema.type === "integer") return Number.isSafeInteger(value);
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "null") return value === null;
  return false;
}

/** Shared strict tool argument parser; missing IDs are tolerated only by the
 * legacy single-call projection, which never exposes or replays those IDs. */
export function modelToolCall(
  request: ModelRequest,
  id: unknown,
  name: string,
  argumentsText: string,
  index: number,
  legacy: boolean,
): ModelToolCall {
  if (id === undefined && legacy) id = `legacy-tool-${index}`;
  if (typeof id !== "string" || !id.trim() || id.length > 256)
    throw new AgentFailure("agent-tool");
  const tool = request.tools?.find((tool) => tool.name === name);
  if (!tool && !legacy) throw new AgentFailure("agent-tool");
  const parsed = toolResult(
    "internal",
    "internal",
    name,
    argumentsText,
    { input_tokens: 0, output_tokens: 0 },
    tool?.parameters,
  );
  if (parsed.kind !== "tool") throw new AgentFailure("agent-tool");
  return { id, name, arguments: parsed.arguments };
}

export function modelResponse(
  provider: string,
  model: string,
  text: string,
  calls: readonly ModelToolCall[],
  tokenUsage: AgentUsage,
  continuation?: ModelContinuation,
): ModelResponse {
  if (new Set(calls.map((call) => call.id)).size !== calls.length)
    throw new AgentFailure("agent-tool");
  if ((!text && !calls.length) || text.length > 4_194_304)
    throw new AgentFailure("agent-result-limit");
  const message: ModelAssistantMessage = {
    role: "assistant",
    parts: text ? [{ media_type: "text/plain", text }] : [],
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  return {
    message: {
      ...message,
      ...(continuation
        ? {
            continuation: {
              ...continuation,
              opaque: {
                ...continuation.opaque,
                binding_sha256: replayBinding(message, continuation.opaque),
              },
            },
          }
        : {}),
    },
    stop_reason: calls.length ? "tool_calls" : "complete",
    provenance: { provider, model, usage: tokenUsage },
  };
}

function replayBinding(
  message: ModelAssistantMessage,
  opaque: Record<string, unknown>,
): string {
  const payload = Object.fromEntries(
    Object.entries(opaque).filter(([key]) => key !== "binding_sha256"),
  );
  return createHash("sha256")
    .update(
      canonicalJsonBytes({
        parts: message.parts.map((part) =>
          "text" in part
            ? part
            : { ...part, data: Buffer.from(part.data).toString("base64") },
        ),
        tool_calls: message.tool_calls ?? [],
        payload,
      }),
    )
    .digest("hex");
}

/** Replay envelopes are bound to the exact adapter route that produced them. */
export function validateModelContinuations(
  request: ModelRequest,
  provider: string,
  model: string,
  format: AgentWireProtocol,
): void {
  for (const message of request.messages) {
    if (message.role !== "assistant" || !message.continuation) continue;
    const state = message.continuation;
    if (
      state.provider !== provider ||
      state.model !== model ||
      state.format !== format
    )
      throw new AgentFailure("agent-model-mismatch");
    if (state.opaque.binding_sha256 !== replayBinding(message, state.opaque))
      throw new AgentFailure("agent-history-continuation");
    const field =
      format === "openai-responses"
        ? "items"
        : format === "anthropic"
          ? "blocks"
          : "reasoning_content";
    if (
      Object.keys(state.opaque).some(
        (key) => key !== field && key !== "binding_sha256",
      )
    )
      throw new AgentFailure("agent-input");
    const content = state.opaque[field];
    if (format === "openai-chat") {
      if (typeof content !== "string") throw new AgentFailure("agent-input");
    } else if (
      !Array.isArray(content) ||
      content.some(
        (item: unknown) =>
          !item ||
          typeof item !== "object" ||
          !("type" in item) ||
          (format === "openai-responses"
            ? !["reasoning", "message", "function_call"].includes(
                String(item.type),
              )
            : !["thinking", "redacted_thinking", "text", "tool_use"].includes(
                String(item.type),
              )),
      )
    )
      throw new AgentFailure("agent-input");
  }
}

export function projectAgentResult(
  call: AgentCall,
  result: ModelResponse,
): AgentResult {
  const calls = result.message.tool_calls ?? [];
  const text = result.message.parts
    .map((part) => ("text" in part ? part.text : ""))
    .join("");
  if (calls.length) {
    const selected =
      calls.length === 1 && !result.message.parts.length ? calls[0] : undefined;
    if (!selected) failWithUsage("agent-tool", result.provenance.usage);
    return {
      kind: "tool",
      name: selected.name,
      arguments: selected.arguments,
      provenance: result.provenance,
    };
  }
  return resultText(
    result.provenance.provider,
    result.provenance.model,
    text,
    result.provenance.usage,
    call.response_schema,
  );
}
