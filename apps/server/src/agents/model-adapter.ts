import { AnthropicMessagesAdapter } from "./anthropic.js";
import type { AdapterConfig } from "./common.js";
import { OpenAIChatAdapter, OpenAIResponsesAdapter } from "./openai.js";
import type { AgentAdapter } from "./protocol.js";

/** Instantiate the wire adapter for a configured model API. */
export function createModelAdapter(
  api: string,
  config: AdapterConfig,
  adaptiveThinking?: boolean,
): AgentAdapter {
  if (api === "openai-responses") return new OpenAIResponsesAdapter(config);
  if (api === "openai-chat-completions") return new OpenAIChatAdapter(config);
  return new AnthropicMessagesAdapter(
    adaptiveThinking ? { ...config, adaptive_thinking: true } : config,
  );
}
