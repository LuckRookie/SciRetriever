import * as Y from "yjs";
import { WRITING_DOC } from "@sciretriever/contracts";

/** By Yjs client: from which character on nothing is known to be on the server's disk. */
export type Written = Map<number, number>;

/** Takes in one change that was made here. */
export function writtenSince(written: Written, update: Uint8Array) {
  for (const { id } of Y.decodeUpdate(update).structs)
    written.set(
      id.client,
      Math.min(written.get(id.client) ?? Infinity, id.clock),
    );
}

/** The deleted files that hold any of these characters. */
export function writtenIn(
  files: Y.Map<Y.Map<unknown>>,
  written: Written,
): string[] {
  if (!written.size) return [];
  return [...files].flatMap(([id, file]) => {
    const text = file.has(WRITING_DOC.deleted) && file.get(WRITING_DOC.text);
    if (!(text instanceof Y.Text)) return [];
    for (let item = text._start; item; item = item.right)
      if (
        !item.deleted &&
        item.id.clock + item.length > (written.get(item.id.client) ?? Infinity)
      )
        return [id];
    return [];
  });
}
