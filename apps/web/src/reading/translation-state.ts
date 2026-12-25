import type {
  DocumentTranslationSummary,
  TextLevel,
} from "@sciretriever/contracts";

/**
 * What `describe` says of a version's translation besides its state (ADR
 * 0089, technical 04 §9.11): it is still being made, and which text it was
 * made from. Both are absent on servers from before them.
 */
type Told = DocumentTranslationSummary & {
  readonly in_progress?: true;
  readonly source_level?: TextLevel;
};
/** The translation is being made: what is done can be read already. */
export const translationRunning = (
  summary: DocumentTranslationSummary | null,
): boolean => (summary as Told | null)?.in_progress === true;
/** The translation was made from a text nobody proofread. */
export const translatedFromDraft = (
  summary: DocumentTranslationSummary | null,
): boolean => (summary as Told | null)?.source_level === "draft";
/**
 * How far the translation is, as one value: another one means there is more
 * to show than what was read before.
 */
export const translationStamp = (
  summary: DocumentTranslationSummary | null,
): string =>
  summary
    ? [
        summary.target_language,
        summary.state,
        summary.translated,
        summary.aligned ?? 0,
        translationRunning(summary),
      ].join("|")
    : "";
