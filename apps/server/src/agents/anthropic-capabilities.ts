import { NetworkConnectionError } from "../network/connection.js";
import { isProxyUnavailable } from "../network/egress.js";
import { NetworkHttpError } from "../network/http.js";
import {
  ANTHROPIC_API_VERSION_HEADER,
  credentialHeader,
  extractRemoteErrorFromBytes,
  isRetryableRemoteError,
} from "./common.js";
import type { ModelRequest } from "./model-protocol.js";
import {
  AgentFailure,
  type AgentToolDeclaration,
  type AgentTransport,
  type ReasoningEffort,
} from "./protocol.js";

/** Minimum `max_tokens` floor when Anthropic thinking is active so thinking cannot starve output. */
export const THINKING_MIN_MAX_TOKENS = 16_384;

/** Wire-level behavioral capabilities detected for an Anthropic `(endpoint, model)` pair. */
export interface AnthropicWireCapabilities {
  /** Whether forced `tool_choice` (`any` / `tool`) is accepted; false -> `auto` + `strict: true` + prompt. */
  readonly forced_tool_choice?: boolean;
  /** Whether `thinking: { type: "disabled" }` is accepted; false -> default-on thinking (`between_tools` at effort <= high). */
  readonly thinking_disabled?: boolean;
  /** Whether `thinking: { type: "between_tools" }` is accepted; false -> omit `thinking` and raise `max_tokens` floor. */
  readonly between_tools?: boolean;
}

export type AnthropicRejectionKind =
  | "forced_tool_choice"
  | "thinking_disabled"
  | "thinking"
  | "strict_tool";

export interface AppliedAnthropicWire {
  readonly body: Record<string, unknown>;
  readonly toolChoiceDegraded: boolean;
  readonly usedBetweenTools: boolean;
  readonly usedStrictTools: boolean;
}

const capabilityCache = new Map<string, AnthropicWireCapabilities>();
const cacheKey = (endpoint: string, model: string) => `${endpoint}\0${model}`;

export function getAnthropicCapabilities(
  endpoint: string,
  model: string,
): AnthropicWireCapabilities | undefined {
  return capabilityCache.get(cacheKey(endpoint, model));
}

export function recordAnthropicCapabilities(
  endpoint: string,
  model: string,
  patch: AnthropicWireCapabilities,
): AnthropicWireCapabilities {
  const key = cacheKey(endpoint, model);
  const prev = capabilityCache.get(key) ?? {};
  const next: AnthropicWireCapabilities = Object.freeze({
    ...prev,
    ...(patch.forced_tool_choice !== undefined
      ? { forced_tool_choice: patch.forced_tool_choice }
      : {}),
    ...(patch.thinking_disabled !== undefined
      ? { thinking_disabled: patch.thinking_disabled }
      : {}),
    ...(patch.between_tools !== undefined
      ? { between_tools: patch.between_tools }
      : {}),
  });
  if (capabilityCache.size >= 512 && !capabilityCache.has(key))
    capabilityCache.clear();
  capabilityCache.set(key, next);
  return next;
}

export function clearAnthropicCapabilities(): void {
  capabilityCache.clear();
}

function parseErrorMessage(body: Uint8Array): {
  readonly type: string | null;
  readonly message: string;
} | null {
  try {
    const raw = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body),
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const err =
      "error" in raw &&
      raw.error &&
      typeof raw.error === "object" &&
      !Array.isArray(raw.error)
        ? (raw.error as Record<string, unknown>)
        : (raw as Record<string, unknown>);
    const type = typeof err.type === "string" ? err.type : null;
    const message = typeof err.message === "string" ? err.message : "";
    return { type, message };
  } catch {
    return null;
  }
}

/**
 * Classify a 400 Anthropic error body into a closed capability rejection kind;
 * never retains raw text. Matches only explicit field/limit mentions so
 * unrelated tool or schema validation errors are never misclassified.
 */
export function classifyAnthropicRejection(
  status: number,
  body: Uint8Array,
): AnthropicRejectionKind | null {
  if (status !== 400) return null;
  const parsed = parseErrorMessage(body);
  if (!parsed) return null;
  if (parsed.type !== null && parsed.type !== "invalid_request_error")
    return null;
  const msg = parsed.message;
  if (/\btool_choice\b/iu.test(msg)) return "forced_tool_choice";
  if (/\bthinking\b/iu.test(msg)) {
    if (
      /\bdisabled\b/iu.test(msg) ||
      /\bbetween_tools\b/iu.test(msg) ||
      /cannot\s+be\s+disabled/iu.test(msg) ||
      /\bdisabling\b/iu.test(msg)
    )
      return "thinking_disabled";
    return "thinking";
  }
  if (
    /\bstrict\b/iu.test(msg) ||
    /schema\s+(?:is\s+)?too\s+complex|schema\s+complexity|grammar\s+(?:is\s+)?too\s+(?:large|complex)|compiled\s+grammar/iu.test(
      msg,
    )
  )
    return "strict_tool";
  return null;
}

function mandatoryToolInstruction(
  tools: readonly AgentToolDeclaration[],
): string {
  return tools.length === 1
    ? `You must respond by calling the tool "${tools[0]!.name}". Do not reply with plain text alone.`
    : "You must respond by calling one of the provided tools. Do not reply with plain text alone.";
}

function appendSystemInstruction(
  system: unknown,
  instruction: string,
): Record<string, unknown>[] {
  if (Array.isArray(system) && system.length > 0) {
    return system.map((block, index) => {
      if (
        index === system.length - 1 &&
        block &&
        typeof block === "object" &&
        !Array.isArray(block) &&
        "text" in block &&
        typeof (block as { text: unknown }).text === "string"
      ) {
        const b = block as Record<string, unknown>;
        return { ...b, text: `${b.text}\n\n${instruction}` };
      }
      return block as Record<string, unknown>;
    });
  }
  return [{ type: "text", text: instruction }];
}

function isEffortAtMostHigh(effort: ReasoningEffort): boolean {
  return effort !== "xhigh" && effort !== "max";
}

/**
 * Apply model-level Anthropic options (reasoning effort, thinking mode,
 * `max_tokens` floor, and forced-tool-choice degradation when unsupported).
 * Never emits sampling parameters (`temperature`, `top_p`, `top_k`),
 * `thinking: { type: "disabled" }`, or server-side beta fallbacks.
 */
export function applyAnthropicWireOptions(
  request: Record<string, unknown>,
  call: ModelRequest,
  model: string,
  options: { readonly reasoning: ReasoningEffort; readonly stream: boolean },
  adaptiveThinking: boolean,
  caps: AnthropicWireCapabilities | undefined,
  omitStrict = false,
): AppliedAnthropicWire {
  if (options.reasoning === "none")
    throw new AgentFailure("agent-configuration");
  const requestedMaxTokens =
    typeof request.max_tokens === "number" ? request.max_tokens : 0;
  const cannotDisableThinking = caps?.thinking_disabled === false;
  const useAdaptiveThinking =
    options.reasoning !== "default" && adaptiveThinking;
  const useBetweenTools =
    !adaptiveThinking &&
    cannotDisableThinking &&
    caps?.between_tools !== false &&
    isEffortAtMostHigh(options.reasoning);
  const thinkingActiveByDefault = cannotDisableThinking && !useBetweenTools;

  let next: Record<string, unknown> = {
    ...request,
    model,
    ...(options.stream ? { stream: true } : {}),
  };

  const toolChoiceDegraded =
    caps?.forced_tool_choice === false &&
    Boolean(call.tools?.length) &&
    call.tool_choice === "required";
  let usedStrictTools = false;
  if (toolChoiceDegraded && call.tools?.length) {
    const tools =
      !omitStrict && Array.isArray(next.tools)
        ? next.tools.map((tool) =>
            tool && typeof tool === "object" && !Array.isArray(tool)
              ? { ...(tool as Record<string, unknown>), strict: true }
              : tool,
          )
        : next.tools;
    usedStrictTools = !omitStrict && Array.isArray(next.tools);
    next = {
      ...next,
      system: appendSystemInstruction(
        next.system,
        mandatoryToolInstruction(call.tools),
      ),
      tools,
      tool_choice: { type: "auto" },
    };
  }

  if (useAdaptiveThinking) {
    next = {
      ...next,
      max_tokens: Math.max(requestedMaxTokens, THINKING_MIN_MAX_TOKENS),
      thinking: { type: "adaptive" },
    };
  } else if (useBetweenTools) {
    next = {
      ...next,
      thinking: { type: "between_tools" },
    };
  } else if (thinkingActiveByDefault) {
    next = {
      ...next,
      max_tokens: Math.max(requestedMaxTokens, THINKING_MIN_MAX_TOKENS),
    };
  }

  if (options.reasoning !== "default") {
    next = {
      ...next,
      output_config: {
        ...(next.output_config as Record<string, unknown> | undefined),
        effort: options.reasoning,
      },
    };
  }

  return {
    body: next,
    toolChoiceDegraded,
    usedBetweenTools: useBetweenTools,
    usedStrictTools,
  };
}

function throwProbeHttpError(
  status: number,
  body: Uint8Array,
  credential: string | null,
): never {
  const remote = extractRemoteErrorFromBytes(
    body,
    credential ? [credential] : undefined,
  );
  const details = { http_status: status, ...remote };
  if (status === 401) throw new AgentFailure("agent-auth", false, details);
  if (status === 403)
    throw new AgentFailure("agent-permission", false, details);
  if (status === 429) throw new AgentFailure("agent-quota", true, details);
  throw new AgentFailure(
    status >= 500 ? "agent-remote" : "agent-request",
    status >= 500 && isRetryableRemoteError(remote),
    details,
  );
}

async function sendAnthropicProbe(
  endpoint: string,
  credential: string | null,
  transport: AgentTransport,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const url = new URL(endpoint);
  if (
    (url.protocol === "http:" && credential !== null) ||
    (url.protocol === "https:" && !credential)
  )
    throw new AgentFailure("agent-credentials");
  return transport({
    endpoint,
    method: "POST",
    timeout_ms: 60_000,
    headers: [
      ["content-type", "application/json"],
      ANTHROPIC_API_VERSION_HEADER,
      ...(credential === null
        ? []
        : [credentialHeader("anthropic", credential)]),
      ["accept", "application/json"],
    ],
    body: new TextEncoder().encode(JSON.stringify(body)),
    ...(signal ? { signal } : {}),
  }).catch((error: unknown) => {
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
}

/**
 * Probe an Anthropic model's wire capabilities with minimal closed synthetic
 * requests (`thinking: { type: "disabled" }` and `tool_choice: { type: "any" }`),
 * recording the result in the process capability registry without relying on
 * model name matching.
 */
export async function probeAnthropicCapabilities(
  target: {
    readonly endpoint: string;
    readonly model_name: string;
    readonly credential: string | null;
  },
  transport: AgentTransport,
  probeTool: AgentToolDeclaration,
  probeTextPayload: string,
  maxOutputTokens: number,
  signal?: AbortSignal,
): Promise<AnthropicWireCapabilities> {
  // 1. Check whether `thinking: { type: "disabled" }` is accepted.
  const thinkingRes = await sendAnthropicProbe(
    target.endpoint,
    target.credential,
    transport,
    {
      model: target.model_name,
      max_tokens: maxOutputTokens,
      thinking: { type: "disabled" },
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: probeTextPayload }],
        },
      ],
    },
    signal,
  );
  let thinkingDisabled: boolean;
  if (thinkingRes.status >= 200 && thinkingRes.status <= 299) {
    thinkingDisabled = true;
  } else {
    const kind = classifyAnthropicRejection(
      thinkingRes.status,
      thinkingRes.body,
    );
    if (kind === "thinking_disabled") thinkingDisabled = false;
    else if (kind === "thinking") thinkingDisabled = true;
    else
      throwProbeHttpError(
        thinkingRes.status,
        thinkingRes.body,
        target.credential,
      );
  }

  // 2. Check whether forced `tool_choice: { type: "any" }` is accepted.
  const toolRes = await sendAnthropicProbe(
    target.endpoint,
    target.credential,
    transport,
    {
      model: target.model_name,
      max_tokens: maxOutputTokens,
      ...(thinkingDisabled ? {} : { thinking: { type: "between_tools" } }),
      tools: [
        {
          name: probeTool.name,
          description: probeTool.description,
          input_schema: probeTool.parameters,
        },
      ],
      tool_choice: { type: "any" },
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: probeTextPayload }],
        },
      ],
    },
    signal,
  );
  let forcedToolChoice: boolean;
  if (toolRes.status >= 200 && toolRes.status <= 299) {
    forcedToolChoice = true;
  } else if (
    classifyAnthropicRejection(toolRes.status, toolRes.body) ===
    "forced_tool_choice"
  ) {
    forcedToolChoice = false;
  } else {
    throwProbeHttpError(toolRes.status, toolRes.body, target.credential);
  }

  return recordAnthropicCapabilities(target.endpoint, target.model_name, {
    thinking_disabled: thinkingDisabled,
    forced_tool_choice: forcedToolChoice,
  });
}
