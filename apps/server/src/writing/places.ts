import * as Y from "yjs";
import { textIn } from "./document.js";

/** Some words of a text, by the characters themselves: they stay so wherever those move. */
export interface Place {
  readonly start: Y.RelativePosition;
  readonly end: Y.RelativePosition;
}

/** What is written right before or after the words does not become part of them. */
export const placeOf = (text: Y.Text, from: number, to: number): Place => ({
  start: Y.createRelativePositionFromTypeIndex(text, from, 0),
  end: Y.createRelativePositionFromTypeIndex(text, to, -1),
});

/** Where a position is now; undefined when the document does not have it. */
export function indexOf(
  doc: Y.Doc,
  text: Y.Text,
  position: Y.RelativePosition,
): number | null | undefined {
  // Not followed to what an undo made of it, which only the page that undid knows.
  const at = Y.createAbsolutePositionFromRelativePosition(position, doc, false);
  if (!at) return undefined;
  return at.type === text ? at.index : null;
}

/** From where to where a place is now; null when it is not in the file's text. */
export function rangeOf(
  doc: Y.Doc,
  fileId: string,
  { start, end }: Place,
): readonly [number, number] | null {
  const text = textIn(doc, fileId);
  if (!text) return null;
  const [from, to] = [indexOf(doc, text, start), indexOf(doc, text, end)];
  return typeof from === "number" && typeof to === "number" ? [from, to] : null;
}

/** Words that a change put into a text at once. */
export interface Inserted extends Place {
  readonly file_id: string;
}

/** Those of more than one character, which may be words that come back. */
export function insertedWords(
  events: readonly Y.YEvent<Y.AbstractType<unknown>>[],
  transaction: Y.Transaction,
): readonly Inserted[] {
  let written = 0;
  for (const [client, clock] of transaction.afterState)
    written += clock - (transaction.beforeState.get(client) ?? 0);
  // Typing ends here: a delta takes reading the whole text.
  if (written < 2) return [];
  const found: Inserted[] = [];
  for (const event of events) {
    const { target } = event;
    if (!(target instanceof Y.Text)) continue;
    let at = 0;
    for (const { insert, retain } of event.delta) {
      if (typeof insert === "string") {
        if (insert.length > 1)
          found.push({
            file_id: String(event.path[0]),
            ...placeOf(target, at, at + insert.length),
          });
        at += insert.length;
      } else at += retain ?? 0;
    }
  }
  return found;
}
