/**
 * How a block of the translated page stands as it is set (spec 9.10), in
 * points from its own top. It does not depend on where the block stands, so
 * a block is measured once for each size and leading, and a group's items
 * are placed by adding up (`typeset.ts`).
 */
export interface BlockSize {
  readonly height: number;
  /** The middle of its last line of words. */
  readonly middle: number;
  /** How far its words stand past its right edge. */
  readonly wide: number;
}
/** Reads a block of type `size` and leading `leading`, laid out. */
export function blockSize(
  el: HTMLElement,
  size: number,
  leading: number,
): BlockSize {
  const { top, height } = el.getBoundingClientRect(),
    last = lastLineMiddle(el, size);
  return {
    height,
    middle: last === null ? height - leading / 2 : last - top,
    wide: wordsPast(el),
  };
}
/**
 * The middle of a block's last line of words, in client coordinates: its
 * lowest run of text no taller than a line (a formula's tall parts left
 * out); null when it has none. A line box can stand taller than its leading
 * (a fallback face's ascent), so its words, not its box, say where the line
 * is.
 */
export function lastLineMiddle(el: HTMLElement, size: number): number | null {
  const range = document.createRange();
  range.selectNodeContents(el);
  let most = -Infinity;
  for (const r of range.getClientRects())
    if (r.width > 0.5 && r.height > 0.5 && r.height < size * 1.6)
      most = Math.max(most, (r.top + r.bottom) / 2);
  return Number.isFinite(most) ? most : null;
}
/**
 * How far, in points, a block's words stand past its right edge (a formula
 * too long to break): its visible words only, its formulas' parts that
 * cannot break and its letters. (Not its scroll width: a formula's hidden
 * MathML, one pixel wide where the formula starts, counts there and stands
 * out at a line's end.)
 */
export function wordsPast(block: HTMLElement): number {
  const box = block.getBoundingClientRect(),
    right = box.left + block.clientLeft + block.clientWidth;
  let most = 0;
  for (const base of block.querySelectorAll(".katex-base"))
    most = Math.max(most, base.getBoundingClientRect().right - right);
  const words = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(".katex")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const range = document.createRange();
  for (let node = words.nextNode(); node; node = words.nextNode()) {
    range.selectNodeContents(node);
    for (const r of range.getClientRects())
      if (r.width > 0) most = Math.max(most, r.right - right);
  }
  return most;
}
