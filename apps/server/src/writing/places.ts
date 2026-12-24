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

/** Where a position is now; undefined when the document does not have it, null when it is elsewhere. */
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

/** A position as pages send it, parsed; null when it is none in a text. */
export function positionOf(value: unknown): Y.RelativePosition | null {
  try {
    const position = Y.createRelativePositionFromJSON(value);
    // By name it is no place in a file, and asking for it would make one.
    const id = position.tname === null && (position.item ?? position.type);
    return id && [id.client, id.clock].every(Number.isSafeInteger)
      ? position
      : null;
  } catch {
    return null;
  }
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

/** The first and last characters of places, to be found by the characters. */
export class Anchors {
  private readonly places = new Map<string, readonly Y.ID[]>();
  private readonly byClient = new Map<number, Map<number, Set<string>>>();

  get none(): boolean {
    return !this.places.size;
  }

  set(id: string, place: Place | null): void {
    for (const { client, clock } of this.places.get(id) ?? [])
      this.byClient.get(client)?.get(clock)?.delete(id);
    this.places.delete(id);
    if (!place) return;
    const ends = [place.start.item, place.end.item].filter((at) => at !== null);
    this.places.set(id, ends);
    for (const { client, clock } of ends) {
      let clocks = this.byClient.get(client);
      if (!clocks) this.byClient.set(client, (clocks = new Map()));
      const there = clocks.get(clock);
      if (there) there.add(id);
      else clocks.set(clock, new Set([id]));
    }
  }

  /** Adds to `found` the places that begin or end in an item. */
  collect({ id, length }: Y.Item, found: Set<string>): void {
    const clocks = this.byClient.get(id.client);
    if (!clocks) return;
    // Whichever is fewer: its characters or the ends there are.
    if (length < clocks.size)
      for (let i = 0; i < length; i++)
        for (const one of clocks.get(id.clock + i) ?? []) found.add(one);
    else
      for (const [clock, ids] of clocks)
        if (clock >= id.clock && clock < id.clock + length)
          for (const one of ids) found.add(one);
  }
}

/**
 * Words that were deleted and are put back, by undoing or going back to a
 * version, are new characters. A place whose words are gone takes to them
 * where a change put them back beside what is left of it, when it is plain
 * which they are. Asked in the change itself; it reads no more of a text
 * than what was put in and what was deleted beside that.
 */
export function returned(
  doc: Y.Doc,
  transaction: Y.Transaction,
  anchors: Anchors,
  wordsOf: (id: string) => string,
): ReadonlyMap<string, Place> {
  const moved = new Map<string, Place>();
  if (anchors.none) return moved;
  const written: Y.Item[] = [];
  const isNew = (item: Y.Item) =>
    item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0);
  for (const [client, clock] of transaction.afterState) {
    const before = transaction.beforeState.get(client) ?? 0;
    if (clock === before) continue;
    const structs = doc.store.clients.get(client)!;
    for (let i = structs.length - 1; i >= 0; i--) {
      const item = structs[i]!;
      if (item.id.clock < before) break;
      if (!(item instanceof Y.Item) || item.deleted) continue;
      if (!(item.content instanceof Y.ContentString)) continue;
      written.push(item);
    }
  }
  const seen = new Set<Y.Item>();
  for (const item of written) {
    if (seen.has(item)) continue;
    // All that is new or gone around it, up to the text that stood and stands.
    let first = item;
    while (first.left && (first.left.deleted || isNew(first.left)))
      first = first.left;
    const live: Y.Item[] = [];
    const gone = new Set<string>();
    let last: Y.Item | null = first;
    for (; last && (last.deleted || isNew(last)); last = last.right)
      if (last.deleted) anchors.collect(last, gone);
      else {
        seen.add(last);
        live.push(last);
      }
    if (!gone.size) continue;
    const text = live.map(textOf).join("");
    for (const id of gone) {
      const place = placeAmong(live, text, first.left, last, wordsOf(id));
      if (place) moved.set(id, place);
    }
  }
  return moved;
}

const textOf = (item: Y.Item): string =>
  item.deleted || !(item.content instanceof Y.ContentString)
    ? ""
    : item.content.str;

/** Where `words` stand, if once, in the new items and as much on either side as they may reach into. */
function placeAmong(
  live: readonly Y.Item[],
  text: string,
  left: Y.Item | null,
  right: Y.Item | null,
  words: string,
): Place | null {
  const reach = words.length - 1;
  const before: Y.Item[] = [];
  let ahead = "";
  for (let item = left; item && ahead.length < reach; item = item.left) {
    before.unshift(item);
    ahead = textOf(item) + ahead;
  }
  const after: Y.Item[] = [];
  let behind = "";
  for (let item = right; item && behind.length < reach; item = item.right) {
    after.push(item);
    behind += textOf(item);
  }
  const from = Math.max(0, ahead.length - reach);
  const window = ahead.slice(from) + text + behind.slice(0, reach);
  const at = window.indexOf(words);
  if (at < 0 || window.includes(words, at + 1)) return null;
  const character = (index: number): Y.ID => {
    let skipped = 0;
    for (const items of [before, live, after])
      for (const item of items) {
        const { length } = textOf(item);
        if (index < skipped + length)
          return Y.createID(item.id.client, item.id.clock + index - skipped);
        skipped += length;
      }
    throw new Error("no such character");
  };
  return {
    start: new Y.RelativePosition(null, null, character(from + at), 0),
    end: new Y.RelativePosition(null, null, character(from + at + reach), -1),
  };
}
