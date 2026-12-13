import type { LiteratureSearchItem } from "@sciretriever/contracts";

/**
 * The paper the preview shows (page specs “右栏”): its text, its title in a
 * dialog and the id an action sends all come from this one record. While
 * the paper asked for is still being read, the one shown before may stay in
 * view, but it is not the one asked for, so its actions wait (`current`).
 */
export function previewSubject<
  T extends { literature: { literature_id: string } },
>(
  data: T | undefined,
  asked: string,
): { item: T; id: string; current: boolean } | null {
  if (!data) return null;
  const id = data.literature.literature_id;
  return { item: data, id, current: id === asked };
}

/**
 * A whole-library search in two sections (page specs “搜索结果”): the
 * library's own hits first, read on their own, then the candidates from the
 * mixed hits. When the library's hits could not be read, the mixed hits'
 * collected rows stand in for them, so a failed read never looks like
 * nothing found.
 */
export function searchSections(
  hits: readonly LiteratureSearchItem[],
  library: readonly LiteratureSearchItem[] | undefined,
  libraryFailed: boolean,
  collectedNow: ReadonlySet<string>,
): { items: LiteratureSearchItem[]; candidatesFrom: number } {
  const own =
    library ??
    (libraryFailed ? hits.filter((item) => item.collected === true) : []);
  const shown = new Set(own.map((item) => item.literature.literature_id));
  return {
    items: [
      ...own,
      ...hits.filter(
        (item) =>
          // A candidate added to the library on this page stays in its place.
          (item.collected === false ||
            collectedNow.has(item.literature.literature_id)) &&
          !shown.has(item.literature.literature_id),
      ),
    ],
    candidatesFrom: own.length,
  };
}

/**
 * The papers the library page keeps at hand: the rows listed now and the
 * chosen ones. Rows only seen before are let go, so a long session over
 * many scopes does not keep every paper it ever listed.
 */
export function keepListed(
  known: Map<string, LiteratureSearchItem>,
  items: readonly LiteratureSearchItem[],
  selected: ReadonlySet<string>,
): void {
  const listed = new Set<string>();
  for (const item of items) {
    listed.add(item.literature.literature_id);
    known.set(item.literature.literature_id, item);
  }
  for (const id of known.keys())
    if (!listed.has(id) && !selected.has(id)) known.delete(id);
}

/** Scopes whose row heights are kept for coming back to them. */
const REMEMBERED_SCOPES = 20;
/**
 * Keeps a scope's row heights among the latest scopes' only: an older
 * scope's rows have left the query cache by the time anyone returns to it.
 */
export function keepRecent<T>(memory: Map<string, T>, key: string, value: T) {
  memory.delete(key);
  memory.set(key, value);
  for (const old of memory.keys())
    if (memory.size > REMEMBERED_SCOPES) memory.delete(old);
}
