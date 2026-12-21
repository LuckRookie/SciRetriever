import { randomUUID } from "node:crypto";
import {
  LlmAdapter,
  ToolCallId,
  type ContentBlock,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type RequestMessage,
  type StreamChunk,
} from "@deepseek-ai/dsh-llm";
import type {
  AgentCapabilityAdmission,
  AgentCapabilityRequestLifecycle,
  AgentCapabilitySessionOptions,
} from "../capability.js";
import { AgentFailure, type AgentPart } from "../protocol.js";
import type {
  ModelContinuation,
  ModelMessage,
  ModelToolMessage,
} from "../model-protocol.js";
import type { SessionAttachments } from "./attachments.js";
import { createLogger } from "../../logging/index.js";
import { harnessUsage, modelFailureRecord, promptCacheKey } from "../common.js";

const logger = createLogger("agents.dsh");

export interface ActiveAdmission {
  readonly options: AgentCapabilityAdmission;
  readonly signal: AbortSignal;
  error?: unknown;
  tool_choice_degraded?: boolean;
}

function continuation(value: unknown): ModelContinuation | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || !("response" in value))
    throw new AgentFailure("agent-history-continuation");
  value = value.response;
  if (
    !value ||
    typeof value !== "object" ||
    !("provider" in value) ||
    typeof value.provider !== "string" ||
    !("model" in value) ||
    typeof value.model !== "string" ||
    !("format" in value) ||
    typeof value.format !== "string" ||
    !("opaque" in value) ||
    !value.opaque ||
    typeof value.opaque !== "object" ||
    Array.isArray(value.opaque)
  )
    throw new AgentFailure("agent-history-continuation");
  return {
    provider: value.provider,
    model: value.model,
    format: value.format,
    opaque: value.opaque as Record<string, unknown>,
  };
}

/** Native DSH history is projected at the wire boundary; original events stay intact. */
export function projectMessages(
  messages: readonly RequestMessage[],
  attachments: SessionAttachments,
  statuses: ReadonlyMap<string, ModelToolMessage["status"]>,
  latestImageOnly: boolean,
): ModelMessage[] {
  const images = messages.flatMap((message) =>
    message.content.filter((part) => part.type === "image"),
  );
  const latest = images.at(-1);
  const calls = new Map<string, string>();
  return messages.map((message): ModelMessage => {
    const parts: AgentPart[] = [];
    for (const block of message.content) {
      if (block.type === "text")
        parts.push({ media_type: "text/plain", text: block.text });
      else if (block.type === "image") {
        if (latestImageOnly && block !== latest)
          parts.push({
            media_type: "text/plain",
            text: `[Previous image ${block.attachment.attachmentId}; retained in session history]`,
          });
        else parts.push(attachments.read(block.attachment));
      } else if (block.type !== "tool-call") {
        throw new AgentFailure("agent-history-content");
      }
    }
    if (message.role === "tool") {
      const name = calls.get(message.toolCallId);
      if (!name) throw new AgentFailure("agent-history-tool-pair");
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        name,
        status:
          statuses.get(message.toolCallId) ??
          (message.isError ? "error" : "success"),
        parts,
      };
    }
    if (message.role === "assistant") {
      const toolCalls = message.content.flatMap((block) => {
        if (block.type !== "tool-call") return [];
        const args: unknown = JSON.parse(block.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args))
          throw new AgentFailure("agent-history-tool-arguments");
        calls.set(block.id, block.name);
        return [
          {
            id: block.id,
            name: block.name,
            arguments: args as Record<string, unknown>,
          },
        ];
      });
      const replay = continuation(message.source.replayState);
      return {
        role: "assistant",
        parts,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        ...(replay === undefined ? {} : { continuation: replay }),
      };
    }
    if (message.role === "developer")
      throw new AgentFailure("agent-history-role");
    return { role: message.role, parts };
  });
}

function reportUsage(
  l: AgentCapabilityRequestLifecycle | undefined,
  u: import("../protocol.js").AgentUsage,
  startedAt: number | undefined,
) {
  l?.onUsage?.({
    ...u,
    elapsed_ms:
      startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt),
  });
}

function reportFailure(
  l: AgentCapabilityRequestLifecycle | undefined,
  error: unknown,
  elapsed: number,
  signal: AbortSignal,
) {
  const u = error instanceof AgentFailure ? error.usage : undefined;
  if (u) l?.onUsage?.({ ...u, elapsed_ms: elapsed });
  if (!signal.aborted) l?.onFailed?.(modelFailureRecord(error, elapsed));
  return u;
}
/** One session owns one adapter route; no mutable global current-article binding. */
export class ControlledModelAdapter extends LlmAdapter {
  private readonly seenCallIds = new Set<string>();
  constructor(
    private readonly options: AgentCapabilitySessionOptions,
    private readonly attachments: SessionAttachments,
    private readonly statuses: ReadonlyMap<string, ModelToolMessage["status"]>,
    private readonly admission: () => ActiveAdmission,
  ) {
    super();
  }

  override resolveModel(
    provider: string,
    model: string,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: {
        contextWindow: this.options.modelContext.context_window_tokens,
      },
      defaultMaxTokens: this.options.modelContext.max_output_tokens,
      // Preserve supplied images for the host capability check; never silently downgrade them.
    });
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const active = this.admission();
    // A later request means the framework recovered the previous request failure.
    active.error = undefined;
    const signal = options.signal
      ? AbortSignal.any([options.signal, active.signal])
      : active.signal;
    let lifecycle:
      | Awaited<ReturnType<AgentCapabilityAdmission["admitRequest"]>>
      | undefined;
    const identity = {
      session_id: this.options.id,
      request_id: randomUUID(),
      purpose:
        options.purpose === "compaction"
          ? ("compaction" as const)
          : ("inference" as const),
      provider: this.options.modelContext.provider,
      model: this.options.modelContext.model,
    };
    let dispatchedAt: number | undefined;
    let tokens: import("../protocol.js").AgentUsage | undefined;
    logger.info("model_request_requested", identity);
    try {
      signal.throwIfAborted();
      if (options.sessionId !== this.options.id)
        throw new AgentFailure("agent-session-identity");
      lifecycle = await active.options.admitRequest(identity, signal);
      signal.throwIfAborted();
      const messages = projectMessages(
        options.messages,
        this.attachments,
        this.statuses,
        this.options.image_policy === "latest",
      );
      if (options.system)
        messages.unshift({
          role: "system",
          parts: [{ media_type: "text/plain", text: options.system }],
        });
      const request = {
        role: this.options.role,
        messages,
        required_capabilities: [
          ...(messages.some((message) =>
            message.parts.some((part) => "data" in part),
          )
            ? ["image_input" as const]
            : []),
          ...(options.tools?.length ? ["tool_decision" as const] : []),
        ],
        input_sha256: this.options.input_sha256,
        // DSH stamps the session for routing; adapters turn it into cache affinity.
        cache_key: promptCacheKey(this.options.id),
        ...(options.tools?.length ? { tools: options.tools } : {}),
        ...(options.maxTokens === undefined ||
        (this.options.role === "analysis" &&
          this.options.max_output_tokens === undefined)
          ? {}
          : {
              max_output_tokens: Math.min(
                options.maxTokens,
                options.purpose === "compaction"
                  ? this.options.modelContext.max_output_tokens
                  : (this.options.max_output_tokens ??
                      this.options.modelContext.max_output_tokens),
              ),
            }),
        tool_choice:
          options.purpose === "compaction"
            ? "none"
            : (this.options.tool_choice ?? "auto"),
      } satisfies import("../model-protocol.js").ModelRequest;
      lifecycle?.onRequest?.(request);
      let result: import("../model-protocol.js").ModelResponse;
      for (;;) {
        signal.throwIfAborted();
        const release = await lifecycle?.beforeAttempt?.(signal);
        let limited: AgentFailure;
        let attemptDispatchedAt: number | undefined;
        try {
          result = await this.options.modelCall(request, signal, {
            onDispatched: () => {
              lifecycle?.onDispatched();
              attemptDispatchedAt = dispatchedAt = Date.now();
              logger.info("model_request_dispatched", identity);
            },
            onUsage: (u) => reportUsage(lifecycle, u, attemptDispatchedAt),
          });
          break;
        } catch (error) {
          const elapsed = attemptDispatchedAt
            ? Math.max(0, Date.now() - attemptDispatchedAt)
            : 0;
          tokens = reportFailure(lifecycle, error, elapsed, signal) ?? tokens;
          if (
            !(error instanceof AgentFailure) ||
            error.code !== "agent-quota" ||
            !error.retryable ||
            !lifecycle?.onRateLimited ||
            signal.aborted
          )
            throw error;
          limited = error;
        } finally {
          release?.();
        }
        await lifecycle.onRateLimited(limited.retry_after_ms, signal);
      }
      tokens = result.provenance.usage;
      if (result.tool_choice_degraded) active.tool_choice_degraded = true;
      reportUsage(lifecycle, tokens, dispatchedAt);
      signal.throwIfAborted();
      const batchIds = new Set<string>();
      for (const call of result.message.tool_calls ?? []) {
        if (
          !call.id.trim() ||
          batchIds.has(call.id) ||
          this.seenCallIds.has(call.id)
        )
          throw new AgentFailure("agent-response");
        batchIds.add(call.id);
      }
      for (const id of batchIds) this.seenCallIds.add(id);
      let index = 0;
      const blocks: ContentBlock[] = [
        ...this.attachments.store(result.message.parts),
        ...(result.message.tool_calls ?? []).map(
          (call): ContentBlock => ({
            type: "tool-call",
            id: ToolCallId(call.id),
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          }),
        ),
      ];
      for (const block of blocks) {
        yield { type: "block-start", index, blockType: block.type };
        if (block.type === "text")
          yield { type: "text-delta", index, text: block.text };
        if (block.type === "tool-call")
          yield {
            type: "tool-call-delta",
            index,
            id: block.id,
            name: block.name,
            argumentsDelta: block.arguments,
          };
        yield { type: "block-end", index, block };
        index += 1;
      }
      yield { type: "usage", usage: harnessUsage(result.provenance.usage) };
      yield {
        type: "finish",
        reason: {
          kind: result.stop_reason === "tool_calls" ? "tool-calls" : "stop",
        },
        ...(result.message.continuation === undefined
          ? {}
          : { replayState: { response: result.message.continuation } }),
      };
    } catch (error) {
      active.error = error;
      throw error;
    } finally {
      try {
        lifecycle?.onSettled?.();
      } finally {
        logger.info("model_request_settled", {
          ...identity,
          status: signal.aborted
            ? "cancelled"
            : active.error === undefined
              ? "completed"
              : "failed",
          elapsed_ms:
            dispatchedAt === undefined ? 0 : Date.now() - dispatchedAt,
          ...(tokens ?? {}),
          ...(active.error === undefined
            ? {}
            : {
                code:
                  active.error instanceof AgentFailure
                    ? active.error.code
                    : "agent-execution",
              }),
        });
      }
    }
  }
}
