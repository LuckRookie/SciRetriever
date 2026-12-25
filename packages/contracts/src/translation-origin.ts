import type { TextLevel } from "./draft-document.js";
import { ContractValidationError } from "./index.js";

/** What a read of a translation says of where it comes from (spec 9.11). */
export interface TranslationOrigin {
  /** Being made right now: what is read is what is done so far. */
  readonly in_progress?: true;
  /** The text level it was translated from; absent without a translation. */
  readonly source_level?: TextLevel;
}
/** Those of its fields a value has: older servers give none. */
export const translationOriginKeys = (value: unknown): readonly string[] =>
  ["in_progress", "source_level"].filter(
    (key) => value && typeof value === "object" && Object.hasOwn(value, key),
  );
export function parseTranslationOrigin(
  r: Readonly<Record<string, unknown>>,
): TranslationOrigin {
  if (
    ("in_progress" in r &&
      (r.in_progress !== true || (r.state ?? "partial") !== "partial")) ||
    ("source_level" in r &&
      (!["draft", "proofread"].includes(String(r.source_level)) ||
        ["none", "stale"].includes(String(r.state))))
  )
    throw new ContractValidationError();
  return {
    ...("in_progress" in r ? { in_progress: true } : {}),
    ...("source_level" in r
      ? { source_level: r.source_level as TextLevel }
      : {}),
  };
}
