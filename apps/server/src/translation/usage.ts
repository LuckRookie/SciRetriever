import { promptCacheKey } from "../agents/common.js";
import type { AgentUsage } from "../agents/protocol.js";

export interface UnitTranslationUsage {
  readonly calls: number;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cached_input_tokens?: number | null;
  readonly cache_write_tokens?: number | null;
}
function mergeOptionalTokens(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null | undefined {
  if (a === null || b === null) return null;
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}
export function emptyTranslationUsage(): UnitTranslationUsage {
  return { calls: 0, input_tokens: 0, output_tokens: 0 };
}
export function combineTranslationUsage(
  a: UnitTranslationUsage,
  b: UnitTranslationUsage,
): UnitTranslationUsage {
  const input_tokens =
    a.input_tokens === null || b.input_tokens === null
      ? null
      : a.input_tokens + b.input_tokens;
  const output_tokens =
    a.output_tokens === null || b.output_tokens === null
      ? null
      : a.output_tokens + b.output_tokens;
  const cached = mergeOptionalTokens(
    a.cached_input_tokens,
    b.cached_input_tokens,
  );
  const written = mergeOptionalTokens(
    a.cache_write_tokens,
    b.cache_write_tokens,
  );
  return {
    calls: a.calls + b.calls,
    input_tokens,
    output_tokens,
    ...(cached === undefined ? {} : { cached_input_tokens: cached }),
    ...(written === undefined ? {} : { cache_write_tokens: written }),
  };
}
export function usageFromAgent(u: Partial<AgentUsage>): UnitTranslationUsage {
  return {
    calls: 1,
    input_tokens: u.input_tokens ?? null,
    output_tokens: u.output_tokens ?? null,
    ...(u.cached_input_tokens === undefined
      ? {}
      : { cached_input_tokens: u.cached_input_tokens }),
    ...(u.cache_write_tokens === undefined
      ? {}
      : { cache_write_tokens: u.cache_write_tokens }),
  };
}
export function unknownCallUsage(
  current: UnitTranslationUsage,
): UnitTranslationUsage {
  return combineTranslationUsage(current, {
    calls: 1,
    input_tokens: null,
    output_tokens: null,
    ...(current.cached_input_tokens !== undefined
      ? { cached_input_tokens: null }
      : {}),
    ...(current.cache_write_tokens !== undefined
      ? { cache_write_tokens: null }
      : {}),
  });
}
/** Stable, opaque cache routing key per literature and Lane 2 substep. */
export function lane2CacheKey(literatureId: string, substep: string): string {
  return promptCacheKey(`lane2:${literatureId}:${substep}`);
}
export const TRANSLATION_SINGLE_SCHEMA = {
  type: "object",
  properties: { translation: { type: "string" } },
  required: ["translation"],
  additionalProperties: false,
};
export const TRANSLATION_GLOSSARY_SCHEMA = {
  type: "object",
  properties: {
    terms: {
      type: "array",
      items: {
        type: "object",
        properties: {
          source: { type: "string" },
          translation: { type: "string" },
        },
        required: ["source", "translation"],
        additionalProperties: false,
      },
    },
  },
  required: ["terms"],
  additionalProperties: false,
};
export const TRANSLATION_BATCH_SCHEMA = {
  type: "object",
  properties: {
    translations: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, translation: { type: "string" } },
        required: ["id", "translation"],
        additionalProperties: false,
      },
    },
  },
  required: ["translations"],
  additionalProperties: false,
};
