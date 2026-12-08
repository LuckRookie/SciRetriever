import { findStatus } from "../../../../reading/dom.js";

/** The marks of a search the page's own find draws with (reading.css). */
const HIT = "find-hit",
  CURRENT = "find-current";
const registry = () =>
  typeof CSS !== "undefined" && "highlights" in CSS ? CSS.highlights : null;

/** Takes away what a search in a leaf or a note drew. */
export function clearTextFind(): void {
  registry()?.delete(HIT);
  registry()?.delete(CURRENT);
}

/**
 * Find in what a leaf or a note shows as text (reading-experience 3.10:
 * `.md`, `.txt`, `.json`, a table; a note): every match in the find marks,
 * the current one in its own, brought into the scroll area; the count in
 * the find bar (“2 / 7”, “无结果”). Matches lie within one run of text.
 * Returns the step to the next and the previous one, or null.
 */
export function findInText(
  root: HTMLElement | null,
  scroller: HTMLElement | null,
  query: string,
  status: HTMLElement | null,
): ((step?: 1 | -1) => void) | null {
  clearTextFind();
  const needle = query.trim().toLocaleLowerCase();
  if (!root || !needle) {
    if (status) findStatus(status, "");
    return null;
  }
  const hits: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      // Not in the field being typed in: its words show as they are typed.
      node.parentElement?.closest("textarea, input")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? "").toLocaleLowerCase();
    for (
      let at = text.indexOf(needle);
      at >= 0;
      at = text.indexOf(needle, at + needle.length)
    ) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      hits.push(range);
    }
  }
  const marks = registry();
  if (!hits.length) {
    if (status) findStatus(status, "无结果");
    return null;
  }
  marks?.set(HIT, new Highlight(...hits));
  let current = -1;
  const show = (index: number) => {
    current = (index + hits.length) % hits.length;
    const range = hits[current]!;
    marks?.set(CURRENT, new Highlight(range));
    if (status) findStatus(status, `${current + 1} / ${hits.length}`);
    const area = scroller ?? root;
    const box = range.getBoundingClientRect(),
      frame = area.getBoundingClientRect();
    if (box.top < frame.top + 60 || box.bottom > frame.bottom - 20)
      area.scrollTop += box.top - frame.top - frame.height * 0.28;
  };
  show(0);
  return (step = 1) => show(current + step);
}
