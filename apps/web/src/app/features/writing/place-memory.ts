import * as Y from "yjs";
import { preferences } from "../../data/preferences.js";
import type { Place } from "./marks.js";

/**
 * Where the person last wrote (page specs “稿件页”): the file, and in each
 * file the cursor and the first line on screen. By manuscript, in this
 * browser; the places hold on to the text around them, so they stay right
 * after others wrote above.
 */
interface Kept {
  file: string | null;
  places: Record<string, { head: unknown; top: unknown }>;
}
const keyOf = (manuscript: string) => `writing:place:v1:${manuscript}`;
function read(manuscript: string): Kept {
  try {
    const kept = JSON.parse(
      preferences.read(keyOf(manuscript)) ?? "null",
    ) as Kept | null;
    if (kept && typeof kept.places === "object") return kept;
  } catch {
    // Unreadable: as a manuscript opened for the first time.
  }
  return { file: null, places: {} };
}
export const lastFile = (manuscript: string) => read(manuscript).file;
export function lastPlace(manuscript: string, file: string): Place | null {
  const place = read(manuscript).places[file];
  try {
    return place
      ? {
          head: Y.createRelativePositionFromJSON(place.head),
          top: Y.createRelativePositionFromJSON(place.top),
        }
      : null;
  } catch {
    return null;
  }
}
export function rememberPlace(
  manuscript: string,
  file: string,
  place: Place | null,
) {
  const kept = read(manuscript);
  kept.file = file;
  if (place)
    kept.places[file] = {
      head: Y.relativePositionToJSON(place.head) as unknown,
      top: Y.relativePositionToJSON(place.top) as unknown,
    };
  preferences.write(keyOf(manuscript), JSON.stringify(kept));
}
