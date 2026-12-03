import { canon, indexText } from "./mark-locate.js";
import { markdown } from "./markdown.js";

/**
 * Translation and original aligned by chunk (ADR 0076, reading-experience
 * 3.4.1 and 3.5): which words of a translation answer which of the
 * original, as drawn. The stored pairs are byte ranges in the Markdown of
 * each side; here each range is found in the rendered words of its side and
 * kept as a DOM range. The reading copy and the PDF's translated page both
 * register their translated blocks; marks, 对看 and the selection read them.
 */

/** One pair as drawn: its chunks on the original and in the translation. */
export interface AlignedPair {
  readonly source: readonly Range[];
  readonly translation: readonly Range[];
}
interface Entry {
  readonly compute: () => readonly AlignedPair[];
  value?: readonly AlignedPair[];
}
const registry = new WeakMap<Element, Entry>();
/**
 * A translated block's alignment, worked out on first use; null takes it
 * away (the block is drawn again, or one of its units has none).
 */
export function setAligned(
  block: Element,
  compute: (() => readonly AlignedPair[]) | null,
) {
  if (compute) registry.set(block, { compute });
  else registry.delete(block);
}
/**
 * Whether a chunk's words are still there: a range whose text was replaced
 * (a PDF page's text layer drawn anew) collapses onto what held it.
 */
export const live = (r: Range) => !r.collapsed && r.startContainer.isConnected;
/** Whether every chunk of a pair still lies in the page. */
export const connected = (pair: AlignedPair) =>
  [...pair.source, ...pair.translation].every(live);
/** Whether a block's translation is aligned, without working it out. */
export const isAligned = (block: Element) => registry.has(block);
/** The block's pairs; null when its translation is not aligned. */
export function alignedPairs(block: Element): readonly AlignedPair[] | null {
  const entry = registry.get(block);
  if (!entry) return null;
  // Words drawn anew (a PDF page's text layer) are found again.
  if (!entry.value?.every((pair) => connected(pair)))
    entry.value = entry.compute();
  return entry.value;
}

/** The words a Markdown piece shows: drawn, without a formula's MathML. */
function shown(source: string): string {
  const box = document.createElement("div");
  box.innerHTML = markdown.parse(source, { async: false }) as string;
  for (const el of box.querySelectorAll(".katex-mathml")) el.remove();
  return box.textContent ?? "";
}
/** A Markdown text's shown words, canonical (as marks and places compare them). */
export const shownCanon = (source: string) => canon(shown(source));
type Index = ReturnType<typeof indexText>;
/** Several subtrees' canonical text as one, in order. */
export function indexRoots(
  roots: readonly Node[],
  skip: (node: Text) => boolean,
): Index {
  let text = "";
  const nodes: Text[] = [],
    offsets: number[] = [];
  for (const root of roots) {
    const one = indexText(root, skip);
    text += one.text;
    nodes.push(...one.nodes);
    offsets.push(...one.offsets);
  }
  return { text, nodes, offsets };
}
/**
 * The pieces `[start, end)` (string indices) of `base`, a Markdown text,
 * found in the rendered words `index` holds, as DOM ranges; null for a piece
 * not found. The pieces are looked for in text order, each after the one
 * before, at most a little further on than the words between them, so a
 * short piece (“of the”) is found where it belongs. `from` and `to` bound
 * the search in `index`.
 */
export function placePieces(
  index: Index,
  base: string,
  pieces: readonly (readonly [number, number])[],
  from = 0,
  to = index.text.length,
): (Range | null)[] {
  const order = pieces
    .map((piece, i) => ({ piece, i }))
    .sort((a, b) => a.piece[0] - b.piece[0] || a.piece[1] - b.piece[1]);
  const out: (Range | null)[] = pieces.map(() => null);
  let cursor = from,
    last = 0;
  for (const { piece, i } of order) {
    const want = canon(shown(base.slice(piece[0], piece[1])));
    if (!want) continue;
    const between = canon(shown(base.slice(last, Math.max(last, piece[0]))));
    const at = index.text.indexOf(want, cursor);
    if (at < 0 || at + want.length > to) continue;
    // Not far past where the words between say it is.
    if (at - cursor > between.length * 2 + 24) continue;
    const a = index.nodes[at],
      b = index.nodes[at + want.length - 1];
    if (!a || !b) continue;
    const range = document.createRange();
    range.setStart(a, index.offsets[at]!);
    range.setEnd(b, index.offsets[at + want.length - 1]! + 1);
    out[i] = range;
    cursor = at + want.length;
    last = Math.max(last, piece[1]);
  }
  return out;
}
/** Whether two ranges share some of their text. */
export const meets = (a: Range, b: Range) =>
  a.compareBoundaryPoints(Range.START_TO_END, b) > 0 &&
  a.compareBoundaryPoints(Range.END_TO_START, b) < 0;
/** The pair one of whose chunks is drawn under the point. */
export function pairAt(
  pairs: readonly AlignedPair[],
  x: number,
  y: number,
): AlignedPair | null {
  for (const pair of pairs)
    for (const range of [...pair.translation, ...pair.source])
      for (const r of range.getClientRects())
        if (
          x >= r.left - 1 &&
          x <= r.right + 1 &&
          y >= r.top - 1 &&
          y <= r.bottom + 1
        )
          return pair;
  return null;
}
/**
 * The ranges between the first and the last of the original chunks paired
 * with the translation in `selected` (ADR 0076 §5): a mark made on the
 * translation lies there on the original. Null when no pair is touched.
 */
export function sourceSpan(
  pairs: readonly AlignedPair[],
  selected: Range,
): Range | null {
  let first: Range | null = null,
    last: Range | null = null;
  for (const pair of pairs) {
    if (!pair.translation.some((t) => meets(t, selected))) continue;
    for (const s of pair.source) {
      if (!first || s.compareBoundaryPoints(Range.START_TO_START, first) < 0)
        first = s;
      if (!last || s.compareBoundaryPoints(Range.END_TO_END, last) > 0)
        last = s;
    }
  }
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.startContainer, first.startOffset);
  range.setEnd(last.endContainer, last.endOffset);
  return range;
}
/** The translation chunks paired with original chunks a mark covers. */
export function pairedWith(
  pairs: readonly AlignedPair[],
  covered: (source: Range) => boolean,
): Range[] {
  return pairs.flatMap((pair) =>
    pair.source.some(covered) ? [...pair.translation] : [],
  );
}

const highlights = () =>
  typeof CSS !== "undefined" && "highlights" in CSS ? CSS.highlights : null;
/**
 * 对看 (reading-experience 3.4.1, 3.5): the pair under the pointer, both its
 * sides, on the --reader-pen-soft ground; null clears it. One at a time on
 * the whole page.
 */
export function showPair(pair: AlignedPair | null) {
  const registry = highlights();
  if (!registry) return;
  if (!pair) {
    registry.delete("align-pair");
    return;
  }
  const highlight = new Highlight(...pair.source, ...pair.translation);
  // Over the marks' washes, under a flash.
  highlight.priority = 2;
  registry.set("align-pair", highlight);
}
/**
 * Follows the pointer over `root` and shows the pair under it while
 * `pairsAt(target)` gives the pairs there (none: nothing is shown). Read
 * once a frame; a pressed button (a selection being made) shows nothing.
 */
export function followPairs(
  root: HTMLElement,
  pairsAt: (target: Element) => readonly AlignedPair[] | null,
) {
  let frame = 0,
    last: PointerEvent | null = null,
    shownPair: AlignedPair | null = null;
  const show = (pair: AlignedPair | null) => {
    if (pair === shownPair) return;
    shownPair = pair;
    showPair(pair);
  };
  const look = () => {
    frame = 0;
    const event = last;
    if (!event) return;
    const target = event.target as Element | null;
    const pairs = !event.buttons && target?.closest ? pairsAt(target) : null;
    show(pairs ? pairAt(pairs, event.clientX, event.clientY) : null);
  };
  const move = (event: PointerEvent) => {
    last = event;
    frame ||= requestAnimationFrame(look);
  };
  const leave = () => {
    last = null;
    show(null);
  };
  root.addEventListener("pointermove", move, { passive: true });
  root.addEventListener("pointerleave", leave);
  return () => {
    cancelAnimationFrame(frame);
    root.removeEventListener("pointermove", move);
    root.removeEventListener("pointerleave", leave);
    show(null);
  };
}
