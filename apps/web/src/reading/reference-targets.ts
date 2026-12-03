import type { PdfLinkServices, ReferenceEntry } from "./contract.js";

/**
 * Reference entries under the pointer, for the context menu (reading
 * experience 1.8.2 “参考文献条目”): the PDF's original pages find them by
 * the entry's printed number on the page, the reading copy by its block.
 */
export interface ReferenceTarget {
  readonly entry: ReferenceEntry;
  readonly services: PdfLinkServices;
}
type Source = (
  element: Element,
  x: number,
  y: number,
) => ReferenceTarget | null;
const sources = new Set<Source>();
/** Adds a place to look; returns its removal. */
export function addReferenceSource(source: Source): () => void {
  sources.add(source);
  return () => sources.delete(source);
}
/** The reference entry at an element and point of the reading area, if any. */
export function referenceAt(
  element: Element,
  x: number,
  y: number,
): ReferenceTarget | null {
  for (const source of sources) {
    const found = source(element, x, y);
    if (found) return found;
  }
  return null;
}
