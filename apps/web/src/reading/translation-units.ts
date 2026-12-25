import type {
  DocumentTranslationResult,
  DocumentTranslationSummary,
  TranslationLanguage,
} from "@sciretriever/contracts";
import type { ReadingContext } from "./contract.js";
import { readDocumentTranslation } from "./transport.js";
import { whenUnselected } from "./selection-hold.js";
import { translationRunning, translationStamp } from "./translation-state.js";

export type TranslationUnit = DocumentTranslationResult["units"][number];
/** What is said of a paragraph's translation where the page gives no words. */
export const UNIT_LABELS = {
  untranslated: "未译",
  marks: (count: number) => `批注 ${count}`,
  marksAction: (count: number) => `本段有 ${count} 条批注`,
  loadFailed: "未读取到译文，已按原文显示。",
};
/** A version's translation by every segment its paragraphs cover. */
export type TranslationUnits = ReadonlyMap<string, TranslationUnit>;

export async function readTranslationUnits(
  ctx: ReadingContext,
  documentVersionId: string,
  language: TranslationLanguage | null,
  /** The language it is in, as each part of the answer says. */
  onLanguage: (language: TranslationLanguage) => void,
): Promise<TranslationUnits> {
  const list = await readDocumentTranslation(
    ctx,
    documentVersionId,
    (page) => onLanguage(page.target_language),
    language,
  );
  const map = new Map<string, TranslationUnit>();
  for (const unit of list) for (const id of unit.segment_ids) map.set(id, unit);
  return map;
}
/** Whether a block's paragraphs have more, or other, translation than before. */
const translationGrew = (
  units: readonly TranslationUnit[],
  before: TranslationUnits | null,
): boolean =>
  units.some((unit) => {
    const was = before?.get(unit.unit_id);
    return (
      was?.translation !== unit.translation ||
      !was.alignment !== !unit.alignment
    );
  });

/**
 * The blocks to show anew: those with more, and once nothing `running` is
 * left to wait for, those still without, which are then said to be.
 */
export const grownBlocks = (
  blocks: readonly HTMLElement[],
  unitsOf: (block: HTMLElement) => readonly TranslationUnit[],
  before: TranslationUnits | null,
  running: boolean,
): readonly HTMLElement[] =>
  blocks.filter(
    (el) =>
      translationGrew(unitsOf(el), before) ||
      (!running && el.dataset.translation === "missing"),
  );

/**
 * Follows a translation while it is being made (ADR 0089): `renew` reads it
 * again and says which blocks have more, once for every change `describe`
 * told of, one at a time; `put` shows it there. A block with text selected
 * in it waits until the selection is let go.
 */
export function followTranslation({
  summary,
  signal,
  read,
  renew,
  put,
}: {
  summary: DocumentTranslationSummary | null;
  signal: AbortSignal;
  /** Whether it was read yet; before that it is read as it then is. */
  read: () => boolean;
  renew: () => Promise<readonly HTMLElement[]>;
  put: (grown: readonly HTMLElement[]) => void;
}) {
  let running = translationRunning(summary),
    shown = translationStamp(summary),
    renewing: Promise<void> | null = null;
  const show = whenUnselected(signal, put);
  const toLatest = async () => {
    try {
      for (let done = ""; done !== shown && !signal.aborted; ) {
        done = shown;
        show(await renew());
      }
    } catch (error) {
      // What was read stays; the next change, or opening again, reads it.
      shown = "";
      if (!signal.aborted) throw error;
    } finally {
      renewing = null;
    }
  };
  return {
    running: () => running,
    refresh(summary: DocumentTranslationSummary): Promise<void> {
      running = translationRunning(summary);
      const stamp = translationStamp(summary);
      if (!read()) shown = stamp;
      if (stamp === shown) return renewing ?? Promise.resolve();
      shown = stamp;
      return (renewing ??= toLatest());
    },
  };
}
