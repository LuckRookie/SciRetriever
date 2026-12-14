import type { LibraryQuery } from "@sciretriever/contracts";
import { archiveStrings } from "../../strings.js";

/**
 * Where “生成快照” takes its papers from, and the button's words for it: the
 * chosen papers when any are chosen, otherwise the library's current filter.
 * One decision for both, so the button never names a source it does not use.
 */
export function snapshotSource(
  selected: ReadonlySet<string>,
  query: LibraryQuery,
) {
  return {
    label: archiveStrings.createSnapshot(selected.size),
    definition: selected.size
      ? { kind: "literatures", literature_ids: [...selected] }
      : { kind: "query", query },
  };
}
