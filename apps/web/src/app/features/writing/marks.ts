import * as Y from "yjs";

/** A place in a file that stays where it is as the text around it changes. */
export type Mark = Y.RelativePosition;
export interface Place {
  readonly head: Mark;
  /** The first line on screen. */
  readonly top: Mark;
}
export const markAt = (text: Y.Text, index: number): Mark =>
  Y.createRelativePositionFromTypeIndex(text, Math.min(index, text.length));
/**
 * Where a mark is now; null when it is not in this text. An undo on this page
 * makes new characters of the ones it brings back; `followUndone` goes to those.
 */
export function markIn(
  text: Y.Text,
  mark: Mark,
  followUndone = true,
): number | null {
  const place = text.doc
    ? Y.createAbsolutePositionFromRelativePosition(mark, text.doc, followUndone)
    : null;
  return place?.type === text ? place.index : null;
}
/** The same; the start when the text it was in is gone. */
export const markIndex = (text: Y.Text, mark: Mark | undefined): number =>
  (mark && markIn(text, mark)) ?? 0;
/** Where a line starts, counted from 1; the end of a text with fewer. */
export function lineStart(text: string, line: number): number {
  let at = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", at);
    if (next < 0) return at;
    at = next + 1;
  }
  return at;
}
