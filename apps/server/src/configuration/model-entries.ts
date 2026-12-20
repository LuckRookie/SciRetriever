import {
  effectiveReasoningLevels,
  MODEL_REASONING_LEVELS,
  parseModelReasoningLevels,
  type ModelReasoningEffort,
  type ModelReasoningLevel,
} from "@sciretriever/contracts";
import type {
  ModelConfig,
  OrdinaryConfiguration,
  ProviderConfig,
} from "./index.js";

const REASONING = new Set<string>(["default", ...MODEL_REASONING_LEVELS]);
const MODEL_KEYS = new Set([
  "reasoning",
  "reasoning_levels",
  "adaptive_thinking",
  "image",
  "stream",
  "shared",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parse and freeze all `[models."provider/model"]` configuration entries. */
export function parseModelEntries(
  modelsRaw: unknown,
  providers: Readonly<Record<string, ProviderConfig>>,
  normalizeModelReference: (value: string) => string,
  invalid: () => never,
): Record<string, ModelConfig> {
  if (!isRecord(modelsRaw)) invalid();
  const models: Record<string, ModelConfig> = {};
  for (const [reference, item] of Object.entries(modelsRaw)) {
    if (normalizeModelReference(reference) !== reference || reference in models)
      invalid();
    if (!isRecord(item)) invalid();
    for (const key of Object.keys(item)) {
      if (!MODEL_KEYS.has(key)) invalid();
    }
    const provider = reference.slice(0, reference.indexOf("/"));
    if (!(provider in providers)) invalid();
    const rawReasoning = item.reasoning ?? "default";
    if (typeof rawReasoning !== "string" || !REASONING.has(rawReasoning))
      invalid();
    const reasoning = rawReasoning as ModelReasoningEffort;
    let levels: readonly ModelReasoningLevel[] | undefined;
    if (item.reasoning_levels !== undefined) {
      const parsed = parseModelReasoningLevels(item.reasoning_levels);
      if (!parsed) invalid();
      levels = parsed;
    }
    const boolFlag = (value: unknown, fallback: boolean): boolean => {
      if (value === undefined) return fallback;
      if (typeof value !== "boolean") invalid();
      return value;
    };
    models[reference] = Object.freeze({
      reasoning,
      ...(levels !== undefined ? { reasoning_levels: levels } : {}),
      adaptive_thinking: boolFlag(item.adaptive_thinking, false),
      image: boolFlag(item.image, false),
      stream: boolFlag(item.stream, true),
      shared: boolFlag(item.shared, false),
    });
  }
  return models;
}

function sameReasoningLevels(
  a: readonly ModelReasoningLevel[] | undefined,
  b: readonly ModelReasoningLevel[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((level, index) => level === b[index]);
}

function sameModelConfig(a: ModelConfig, b: ModelConfig): boolean {
  return (
    a.reasoning === b.reasoning &&
    sameReasoningLevels(a.reasoning_levels, b.reasoning_levels) &&
    Boolean(a.adaptive_thinking) === Boolean(b.adaptive_thinking) &&
    a.image === b.image &&
    a.stream === b.stream &&
    a.shared === b.shared
  );
}

/**
 * Validate reasoning levels ONLY for models added or modified in this save
 * (or whose provider API changed). Returns a user-facing reason naming the
 * offending model reference, or null when valid.
 */
export function invalidChangedModelReasoningMessage(
  previous: Pick<OrdinaryConfiguration, "providers" | "models">,
  next: Pick<OrdinaryConfiguration, "providers" | "models">,
  onlyRefs?: ReadonlySet<string>,
): string | null {
  for (const [ref, nextModel] of Object.entries(next.models)) {
    if (onlyRefs && !onlyRefs.has(ref)) continue;
    if (nextModel.reasoning === "default") continue;
    const providerName = ref.slice(0, ref.indexOf("/"));
    const nextApi = next.providers[providerName]?.api;
    if (!nextApi) continue;
    const prevModel = previous.models[ref];
    const prevApi = previous.providers[providerName]?.api;
    if (
      prevModel !== undefined &&
      prevApi === nextApi &&
      sameModelConfig(prevModel, nextModel)
    )
      continue;
    if (
      !effectiveReasoningLevels(nextApi, nextModel.reasoning_levels).includes(
        nextModel.reasoning,
      )
    )
      return `模型 ${ref} 的推理强度 "${nextModel.reasoning}" 不在允许的档位中。`;
  }
  return null;
}

/** Optional reasoning metadata projected onto read/available model views. */
export function modelReasoningExtras(
  model: Pick<ModelConfig, "reasoning_levels" | "adaptive_thinking">,
): {
  readonly reasoning_levels?: readonly ModelReasoningLevel[];
  readonly adaptive_thinking?: boolean;
} {
  return {
    ...(model.reasoning_levels
      ? { reasoning_levels: model.reasoning_levels }
      : {}),
    ...(model.adaptive_thinking ? { adaptive_thinking: true } : {}),
  };
}

/** Optional reasoning metadata projected from an unparsed account-layer model table. */
export function rawModelReasoningExtras(raw: Record<string, unknown>): {
  readonly reasoning_levels?: readonly ModelReasoningLevel[];
  readonly adaptive_thinking?: boolean;
} {
  const parsedLevels =
    raw.reasoning_levels !== undefined
      ? parseModelReasoningLevels(raw.reasoning_levels)
      : null;
  return {
    ...(parsedLevels ? { reasoning_levels: parsedLevels } : {}),
    ...(raw.adaptive_thinking === true ? { adaptive_thinking: true } : {}),
  };
}

/** Serialize one model entry for TOML rendering or account-layer synthesis. */
export function modelSectionForRender(
  model: ModelConfig,
  includeShared = true,
): Record<string, unknown> {
  return {
    reasoning: model.reasoning,
    ...(model.reasoning_levels !== undefined
      ? { reasoning_levels: [...model.reasoning_levels] }
      : {}),
    ...(model.adaptive_thinking ? { adaptive_thinking: true } : {}),
    image: model.image,
    stream: model.stream,
    ...(includeShared && model.shared ? { shared: true } : {}),
  };
}
