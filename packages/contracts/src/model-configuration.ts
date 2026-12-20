/** Provider-neutral model reasoning-level defaults and provider model-list contracts. */

export const MODEL_REASONING_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ModelReasoningLevel = (typeof MODEL_REASONING_LEVELS)[number];

export type ModelReasoningEffort = "default" | ModelReasoningLevel;

const ANTHROPIC_REASONING_LEVELS: readonly ModelReasoningLevel[] =
  Object.freeze(["low", "medium", "high", "xhigh", "max"]);

const OPENAI_REASONING_LEVELS: readonly ModelReasoningLevel[] = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export const FALLBACK_REASONING_LEVELS: readonly ModelReasoningLevel[] =
  Object.freeze(["low", "medium", "high"]);

export const DEFAULT_REASONING_LEVELS_BY_API: Readonly<
  Record<string, readonly ModelReasoningLevel[]>
> = Object.freeze({
  "anthropic-messages": ANTHROPIC_REASONING_LEVELS,
  "openai-responses": OPENAI_REASONING_LEVELS,
  "openai-chat-completions": OPENAI_REASONING_LEVELS,
});

export function defaultReasoningLevelsForApi(
  api: string,
): readonly ModelReasoningLevel[] {
  return DEFAULT_REASONING_LEVELS_BY_API[api] ?? FALLBACK_REASONING_LEVELS;
}

export function effectiveReasoningLevels(
  api: string,
  declared?: readonly ModelReasoningLevel[],
): readonly ModelReasoningLevel[] {
  return declared !== undefined ? declared : defaultReasoningLevelsForApi(api);
}

const REASONING_LEVEL_LOOKUP = new Set<string>(MODEL_REASONING_LEVELS);

export function parseModelReasoningLevels(
  value: unknown,
): readonly ModelReasoningLevel[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const levels: ModelReasoningLevel[] = [];
  for (const entry of value) {
    if (
      typeof entry !== "string" ||
      !REASONING_LEVEL_LOOKUP.has(entry) ||
      seen.has(entry)
    )
      return null;
    seen.add(entry);
    levels.push(entry as ModelReasoningLevel);
  }
  return Object.freeze(levels);
}

export interface ProviderModelEntry {
  readonly id: string;
  readonly display_name?: string;
  readonly image?: boolean;
  readonly adaptive_thinking?: boolean;
  readonly reasoning_levels?: readonly ModelReasoningLevel[];
  readonly context_window?: number;
  readonly max_output_tokens?: number;
}

export interface ProviderModelListResult {
  readonly provider: string;
  readonly api: string;
  readonly endpoint: string;
  readonly models: readonly ProviderModelEntry[];
  readonly truncated: boolean;
  readonly total_returned: number;
}
