import {
  modelRequestFromAgentCall,
  validateModelRequest,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCall,
} from "./model-protocol.js";
import {
  AgentFailure,
  failWithUsage,
  type AgentAdapter,
  type AgentCall,
  type AgentCallLifecycle,
  type AgentResult,
  type AgentUsage,
  type ReasoningEffort,
} from "./protocol.js";
import {
  applyAnthropicWireOptions,
  classifyAnthropicRejection,
  getAnthropicCapabilities,
  recordAnthropicCapabilities,
  type AnthropicRejectionKind,
  type AnthropicWireCapabilities,
  type AppliedAnthropicWire,
} from "./anthropic-capabilities.js";
import {
  extractRemoteError,
  isRetryableRemoteError,
  post,
  parseJson,
  modelRequestBody,
  modelResponse,
  modelToolCall,
  projectAgentResult,
  validateModelContinuations,
  sseEvents,
  usage,
  type AdapterConfig,
} from "./common.js";

/**
 * Messages reports uncached input apart from cache reads and writes; the
 * shared usage counts every prompt token in `input_tokens`.
 */
function messagesUsage(raw: Record<string, unknown>): AgentUsage {
  const optional = (key: string) =>
    raw[key] === undefined || raw[key] === null
      ? undefined
      : (raw[key] as number);
  const read = optional("cache_read_input_tokens"),
    written = optional("cache_creation_input_tokens");
  const input = raw.input_tokens;
  return usage({
    input_tokens:
      Number.isSafeInteger(input) &&
      (read === undefined || Number.isSafeInteger(read)) &&
      (written === undefined || Number.isSafeInteger(written))
        ? (input as number) + (read ?? 0) + (written ?? 0)
        : input,
    output_tokens: raw.output_tokens,
    ...(read === undefined ? {} : { cached_input_tokens: read }),
    ...(written === undefined ? {} : { cache_write_tokens: written }),
  });
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new AgentFailure("agent-protocol");
  return value as Record<string, unknown>;
}
function textValue(value: unknown): string {
  if (typeof value !== "string") throw new AgentFailure("agent-protocol");
  return value;
}

function acceptAnthropicThinking(block: Record<string, unknown>): void {
  if (
    block.type === "thinking"
      ? typeof block.thinking !== "string" ||
        typeof block.signature !== "string" ||
        !block.signature
      : block.type !== "redacted_thinking" || typeof block.data !== "string"
  )
    throw new AgentFailure("agent-protocol");
}

function assertAnthropicStop(
  stop: string | undefined,
  hasCalls: boolean,
  u: AgentUsage,
) {
  if (stop === "max_tokens") failWithUsage("agent-truncated", u);
  if (stop === "refusal") failWithUsage("agent-refusal", u);
  if (hasCalls && stop !== "tool_use") failWithUsage("agent-tool", u);
  if (!hasCalls && stop !== "end_turn" && stop !== "stop_sequence")
    failWithUsage("agent-protocol", u);
}

/**
 * Before a truncation retry: report the first attempt's usage, and keep the
 * caller from being told a second time that the call went out (browser
 * decisions refuse a second dispatch).
 */
function reportAndRedispatch(
  lifecycle: AgentCallLifecycle | undefined,
  usage: AgentUsage,
): AgentCallLifecycle | undefined {
  const onUsage = lifecycle?.onUsage;
  onUsage?.(usage);
  return (
    lifecycle && { onDispatched: () => {}, ...(onUsage ? { onUsage } : {}) }
  );
}

export class AnthropicMessagesAdapter implements AgentAdapter {
  readonly provider: string;
  readonly model: string;
  private readonly config: AdapterConfig;
  constructor(config: AdapterConfig) {
    this.provider = config.provider;
    this.model = config.model;
    this.config = config;
  }
  async execute(
    call: AgentCall,
    options: { readonly reasoning: ReasoningEffort; readonly stream: boolean },
    signal?: AbortSignal,
    lifecycle?: AgentCallLifecycle,
  ): Promise<AgentResult> {
    const res = await this.runModel(
      modelRequestFromAgentCall(call),
      options,
      signal,
      lifecycle,
      true,
    );
    if (
      res.tool_choice_degraded &&
      call.tools?.length &&
      !call.response_schema &&
      !res.message.tool_calls?.length
    )
      failWithUsage("agent-tool", res.provenance.usage);
    return projectAgentResult(call, res);
  }
  async executeModel(
    request: ModelRequest,
    options: { readonly reasoning: ReasoningEffort; readonly stream: boolean },
    signal?: AbortSignal,
    lifecycle?: AgentCallLifecycle,
  ): Promise<ModelResponse> {
    validateModelRequest(request);
    return this.runModel(request, options, signal, lifecycle, false);
  }
  private async sendWithFallbacks(
    baseRequest: Record<string, unknown>,
    call: ModelRequest,
    options: { readonly reasoning: ReasoningEffort; readonly stream: boolean },
    signal: AbortSignal | undefined,
    lifecycle: AgentCallLifecycle | undefined,
  ): Promise<{
    readonly response: Awaited<ReturnType<typeof post>>;
    readonly applied: AppliedAnthropicWire;
    readonly effectiveCaps: AnthropicWireCapabilities;
  }> {
    let overrides: AnthropicWireCapabilities = {};
    let pendingCache: AnthropicWireCapabilities = {};
    let omitStrict = false;
    let firstError: unknown;
    for (let attempt = 0; ; attempt++) {
      const effectiveCaps: AnthropicWireCapabilities = {
        ...getAnthropicCapabilities(this.config.endpoint, this.model),
        ...overrides,
      };
      const applied = applyAnthropicWireOptions(
        baseRequest,
        call,
        this.model,
        options,
        this.config.adaptive_thinking === true,
        effectiveCaps,
        omitStrict,
      );
      let rejected: AnthropicRejectionKind | null = null;
      const observingConfig: AdapterConfig = {
        ...this.config,
        transport: async (request) => {
          const res = await this.config.transport(request);
          if (res.status === 400)
            rejected = classifyAnthropicRejection(res.status, res.body);
          return res;
        },
      };
      try {
        const response = await post(
          observingConfig,
          call,
          applied.body,
          options.stream,
          signal,
          "anthropic",
          attempt === 0 ? lifecycle : undefined,
        );
        if (Object.keys(pendingCache).length > 0)
          recordAnthropicCapabilities(
            this.config.endpoint,
            this.model,
            pendingCache,
          );
        return { response, applied, effectiveCaps };
      } catch (error) {
        if (error instanceof AgentFailure && error.code === "agent-request") {
          if (
            rejected === "forced_tool_choice" &&
            effectiveCaps.forced_tool_choice === undefined &&
            overrides.forced_tool_choice === undefined &&
            call.tools?.length &&
            call.tool_choice === "required"
          ) {
            firstError ??= error;
            overrides = { ...overrides, forced_tool_choice: false };
            pendingCache = { ...pendingCache, forced_tool_choice: false };
            continue;
          }
          if (
            (rejected === "thinking" || rejected === "thinking_disabled") &&
            applied.usedBetweenTools &&
            overrides.between_tools === undefined
          ) {
            firstError ??= error;
            overrides = { ...overrides, between_tools: false };
            pendingCache = { ...pendingCache, between_tools: false };
            continue;
          }
          if (
            rejected === "strict_tool" &&
            applied.usedStrictTools &&
            !omitStrict
          ) {
            firstError ??= error;
            omitStrict = true;
            continue;
          }
        }
        // Report the first rejection only when the fallback was refused the
        // same way; a rate limit, outage or cancellation on the retry is the
        // real outcome and keeps its own code.
        throw firstError !== undefined &&
          error instanceof AgentFailure &&
          error.code === "agent-request"
          ? firstError
          : error;
      }
    }
  }
  private shouldRetryThinkingTruncation(
    baseRequest: Record<string, unknown>,
    call: ModelRequest,
    options: { readonly reasoning: ReasoningEffort; readonly stream: boolean },
    applied: AppliedAnthropicWire,
    effectiveCaps: AnthropicWireCapabilities,
    orderedBlocks: readonly Record<string, unknown>[],
    stopReason: string | undefined,
    retriedThinking: boolean,
  ): boolean {
    if (
      applied.body.thinking !== undefined ||
      effectiveCaps.thinking_disabled !== undefined ||
      !orderedBlocks.some(
        (b) => b.type === "thinking" || b.type === "redacted_thinking",
      )
    )
      return false;
    recordAnthropicCapabilities(this.config.endpoint, this.model, {
      thinking_disabled: false,
    });
    if (stopReason !== "max_tokens" || retriedThinking) return false;
    const nextApplied = applyAnthropicWireOptions(
      baseRequest,
      call,
      this.model,
      options,
      this.config.adaptive_thinking === true,
      { ...effectiveCaps, thinking_disabled: false },
    );
    return (
      nextApplied.body.thinking !== undefined ||
      nextApplied.body.max_tokens !== applied.body.max_tokens
    );
  }
  private async runModel(
    call: ModelRequest,
    options: { readonly reasoning: ReasoningEffort; readonly stream: boolean },
    signal: AbortSignal | undefined,
    lifecycle: AgentCallLifecycle | undefined,
    legacy: boolean,
    retriedThinking = false,
  ): Promise<ModelResponse> {
    validateModelContinuations(call, this.provider, this.model, "anthropic");
    const baseRequest = modelRequestBody(call, "anthropic");
    const { response, applied, effectiveCaps } = await this.sendWithFallbacks(
      baseRequest,
      call,
      options,
      signal,
      lifecycle,
    );
    let text = "";
    const calls: ModelToolCall[] = [];
    const orderedBlocks: Record<string, unknown>[] = [];
    let tokenUsage: AgentUsage;
    let stopReason: string | undefined;
    if (!options.stream) {
      const value = parseJson(response);
      if (
        value.model !== this.model ||
        (value.type !== undefined && value.type !== "message") ||
        (value.role !== undefined && value.role !== "assistant") ||
        !Array.isArray(value.content) ||
        value.content.length === 0 ||
        typeof value.stop_reason !== "string"
      )
        throw new AgentFailure("agent-protocol");
      stopReason = value.stop_reason;
      for (const block of value.content) {
        const item = record(block);
        if (item.type === "text") text += textValue(item.text);
        else if (item.type === "tool_use") {
          if (
            !item.input ||
            typeof item.input !== "object" ||
            Array.isArray(item.input)
          )
            throw new AgentFailure("agent-tool");
          calls.push(
            modelToolCall(
              call,
              item.id,
              textValue(item.name),
              JSON.stringify(item.input),
              calls.length,
              legacy,
            ),
          );
        } else if (
          item.type === "thinking" ||
          item.type === "redacted_thinking"
        )
          acceptAnthropicThinking(item);
        else throw new AgentFailure("agent-protocol");
        orderedBlocks.push(item);
      }
      tokenUsage = messagesUsage(record(value.usage));
    } else {
      let started = false;
      let stopped = false;
      let messageDeltaSeen = false;
      let indexedStream: boolean | undefined;
      let blockCount = 0;
      let active:
        | {
            index?: number;
            type: "text" | "tool_use" | "thinking" | "redacted_thinking";
            wire: Record<string, unknown>;
            id?: unknown;
            name: string;
            arguments: string;
            initialInput?: Record<string, unknown>;
          }
        | undefined;
      let inputUsage: Record<string, unknown> = {};
      let outputTokens: unknown;
      for (const event of sseEvents(response, false)) {
        const type = event.type;
        if (stopped && type !== "ping")
          throw new AgentFailure("agent-protocol");
        if (type === "message_start") {
          if (started) throw new AgentFailure("agent-protocol");
          const message = record(event.message);
          if (
            (message.model !== undefined && message.model !== this.model) ||
            (message.role !== undefined && message.role !== "assistant")
          )
            throw new AgentFailure("agent-model-mismatch");
          started = true;
          inputUsage = record(message.usage);
        } else if (type === "content_block_start") {
          if (!started || messageDeltaSeen || active)
            throw new AgentFailure("agent-protocol");
          if (event.index === undefined) {
            indexedStream ??= false;
            if (indexedStream) throw new AgentFailure("agent-protocol");
          } else {
            indexedStream ??= true;
            if (
              !indexedStream ||
              !Number.isSafeInteger(event.index) ||
              event.index !== blockCount
            )
              throw new AgentFailure("agent-protocol");
          }
          const block = record(event.content_block);
          if (
            block.type !== "text" &&
            block.type !== "tool_use" &&
            block.type !== "thinking" &&
            block.type !== "redacted_thinking"
          )
            throw new AgentFailure("agent-protocol");
          active = {
            ...(event.index !== undefined
              ? { index: event.index as number }
              : {}),
            type: block.type,
            wire: { ...block },
            name: block.type === "tool_use" ? textValue(block.name) : "",
            arguments: "",
            ...(block.type === "tool_use"
              ? {
                  id: block.id,
                  ...(block.input !== undefined
                    ? { initialInput: record(block.input) }
                    : {}),
                }
              : {}),
          };
          if (block.type === "text" && block.text !== undefined)
            text += textValue(block.text);
        } else if (type === "content_block_delta") {
          if (!active || (indexedStream && event.index !== active.index))
            throw new AgentFailure("agent-protocol");
          const delta = record(event.delta);
          if (delta.type === "text_delta" && active.type === "text") {
            text += textValue(delta.text);
            active.wire.text =
              textValue(active.wire.text ?? "") + textValue(delta.text);
          } else if (
            delta.type === "input_json_delta" &&
            active.type === "tool_use"
          )
            active.arguments += textValue(delta.partial_json);
          else if (
            delta.type === "thinking_delta" &&
            active.type === "thinking"
          )
            active.wire.thinking =
              textValue(active.wire.thinking ?? "") + textValue(delta.thinking);
          else if (
            delta.type === "signature_delta" &&
            active.type === "thinking"
          )
            active.wire.signature =
              textValue(active.wire.signature ?? "") +
              textValue(delta.signature);
          else throw new AgentFailure("agent-protocol");
        } else if (type === "content_block_stop") {
          if (!active || (indexedStream && event.index !== active.index))
            throw new AgentFailure("agent-protocol");
          if (active.type === "tool_use")
            calls.push(
              modelToolCall(
                call,
                active.id,
                active.name,
                active.arguments || JSON.stringify(active.initialInput ?? {}),
                calls.length,
                legacy,
              ),
            );
          if (active.type === "thinking" || active.type === "redacted_thinking")
            acceptAnthropicThinking(active.wire);
          if (active.type === "tool_use")
            active.wire.input = calls.at(-1)?.arguments;
          orderedBlocks.push(active.wire);
          active = undefined;
          blockCount++;
        } else if (type === "message_delta") {
          if (!started || active || messageDeltaSeen)
            throw new AgentFailure("agent-protocol");
          const delta = record(event.usage);
          outputTokens = delta.output_tokens;
          // A cumulative delta may restate input and cache counts.
          for (const key of [
            "input_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
          ])
            if (delta[key] !== undefined && delta[key] !== null)
              inputUsage = { ...inputUsage, [key]: delta[key] };
          stopReason = textValue(record(event.delta).stop_reason);
          messageDeltaSeen = true;
        } else if (type === "message_stop") {
          if (!started || !messageDeltaSeen || active)
            throw new AgentFailure("agent-protocol");
          stopped = true;
        } else if (type === "error") {
          const remote = extractRemoteError(event);
          throw new AgentFailure(
            "agent-remote",
            isRetryableRemoteError(remote),
            {
              http_status: response.status,
              ...remote,
            },
          );
        } else if (type !== "ping") throw new AgentFailure("agent-protocol");
      }
      if (
        !started ||
        !stopped ||
        !messageDeltaSeen ||
        active ||
        !Number.isSafeInteger(inputUsage.input_tokens) ||
        !Number.isSafeInteger(outputTokens)
      )
        throw new AgentFailure("agent-truncated");
      tokenUsage = messagesUsage({
        ...inputUsage,
        output_tokens: outputTokens,
      });
    }
    if (
      this.shouldRetryThinkingTruncation(
        baseRequest,
        call,
        options,
        applied,
        effectiveCaps,
        orderedBlocks,
        stopReason,
        retriedThinking,
      )
    ) {
      const next = reportAndRedispatch(lifecycle, tokenUsage);
      return this.runModel(call, options, signal, next, legacy, true);
    }
    assertAnthropicStop(stopReason, calls.length > 0, tokenUsage);
    const res = modelResponse(
      this.provider,
      this.model,
      text,
      calls,
      tokenUsage,
      orderedBlocks.length
        ? {
            provider: this.provider,
            model: this.model,
            format: "anthropic",
            opaque: { blocks: orderedBlocks },
          }
        : undefined,
    );
    return applied.toolChoiceDegraded
      ? { ...res, tool_choice_degraded: true }
      : res;
  }
}
