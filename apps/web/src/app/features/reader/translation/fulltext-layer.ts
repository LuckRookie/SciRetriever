import {
  utf8Indexer,
  type DocumentAlignmentPair,
  type FullTextBlock,
  type FullTextPage,
  type ReadingMark,
  type TranslatedPageItem,
  type TranslatedPageLayoutPage,
} from "@sciretriever/contracts";
import {
  alignedPairs,
  followPairs,
  indexRoots,
  live,
  pairedWith,
  placePieces,
  setAligned,
  shownCanon,
  type AlignedPair,
} from "../../../../reading/aligned.js";
import {
  indexText,
  locate as locateText,
  PLACE,
} from "../../../../reading/mark-locate.js";
import type { PdfPageView } from "../../../../reading/contract.js";
import { markdown } from "../../../../reading/markdown.js";
import { originalPdfText } from "../../../../reading/marks.js";
import { acquireCleanPdf, warmCleanPdf } from "./clean-pdf.js";
import type {
  TranslatedPageState,
  TranslatedPages,
} from "./translated-pages.js";
import { layTwinLinks } from "./twin-links.js";
import {
  baseSize,
  facesFor,
  fitPageSteps,
  groupElement,
  refitGroup,
  type GroupFit,
  type GroupSet,
  type SetItem,
} from "./typeset.js";

export type FullTextMode = "off" | "pair" | "only";
/**
 * What the translated pages are drawn on (ADR 0083): nothing yet (the
 * text version not known), why there is nothing, or the reader of the
 * pages' layout and clean pages, page by page (spec 9.10 “按页生成”).
 */
export type TranslatedPageSource =
  | { readonly state: "pending" }
  | { readonly state: "failed"; readonly reason: string }
  | { readonly state: "pages"; readonly pages: TranslatedPages };
/** The longest a page's clean page waits for a page more in view (`behind`). */
const BEHIND_MS = 4000;
/** Gap between a page and its twin, the same as fit zoom leaves for it. */
const GAP = 24;
/** What a page that keeps its original says (document spec 9.10). */
export const KEPT_NOTE = {
  "no-text-layer": "此页无 PDF 自带的文字，译文请在读本中查看",
  other: "此页无法替换原文",
} as const;
/**
 * What the dot beside a group set at the lowest size and still too long
 * says on hover (spec 9.10); the page itself says nothing.
 */
export const OVERFLOW_NOTE = "此处译文排不下，已缩到最小字号";

/**
 * The words of a text as spec 6.3 compares them: compatibility forms,
 * lower case, a formula's commands left out, a word broken at a line end
 * by a hyphen joined again; a word is a run of letters and digits.
 */
const printWords = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\\[a-z]+/gu, " ")
    .replace(/(?<=\p{L})[-­‐]\s+(?=\p{L})/gu, "")
    .match(/[\p{L}\p{N}]+/gu) ?? [];
/** A page's text layer as `inPrint` reads it. */
export interface PrintedText {
  readonly words: ReadonlySet<string>;
  /** Its letters and digits run together, for a word the layer split. */
  readonly run: string;
}
/** The words of a page's text layer, its spans kept apart. */
export function printedText(text: string): PrintedText {
  const words = printWords(text);
  return { words: new Set(words), run: words.join("") };
}
/** Words this long are also looked for inside the run of the text layer. */
const RUN_WORD = 4;
/**
 * Whether any word of a block's original is on the page's text layer
 * (spec 9.10 “对上叶块”): a block none of whose words is there is words
 * inside a figure (a compound's number, a panel's letter), never on the
 * text layer, and is not marked unplaced. A page with no text read at
 * all decides nothing: every block counts as printed.
 */
export function inPrint(source: string, page: PrintedText): boolean {
  if (!page.words.size) return true;
  return printWords(source).some(
    (w) => page.words.has(w) || (w.length >= RUN_WORD && page.run.includes(w)),
  );
}

/**
 * The letters and digits of a text, compared alike in the parser's source
 * and a mark's quote: a formula keeps its letters ("$J - V$" is the print's
 * "J–V") without its commands, and Greek letters are left out on both
 * sides (the source writes "\chi", the print "χ").
 */
export const words = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\\[a-z]+/gu, "")
    .replace(/[\u0370-\u03ff]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
type Region = readonly [number, number, number, number];
/** The outer box of an item's original lines, in 0–1000 page coordinates. */
export function linesRegion(
  item: Pick<TranslatedPageItem, "lines">,
  size: readonly [number, number],
): Region {
  const [w, h] = size;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [a, b, c, d] of item.lines) {
    x0 = Math.min(x0, a);
    y0 = Math.min(y0, b);
    x1 = Math.max(x1, c);
    y1 = Math.max(y1, d);
  }
  if (x0 > x1) return [0, 0, 0, 0];
  const r = (v: number) => Math.round(v * 10) / 10;
  return [
    r((x0 / w) * 1000),
    r((y0 / h) * 1000),
    r((x1 / w) * 1000),
    r((y1 / h) * 1000),
  ];
}
/** Whether a block's text and a mark's words overlap: one holds the other's head or tail. */
function shares(source: string, quote: string) {
  if (!source || !quote) return true;
  const k = (t: string) => Math.min(16, t.length);
  return (
    source.includes(quote.slice(0, k(quote))) ||
    source.includes(quote.slice(-k(quote))) ||
    quote.includes(source.slice(0, k(source))) ||
    quote.includes(source.slice(-k(source)))
  );
}
/**
 * The marks drawn on each block of a translated page (ADR 0051: per block,
 * no word alignment), by index of `blocks` (regions in 0–1000 page
 * coordinates). Only a block that holds some of a mark's words is marked:
 * - each line box of the mark ([x, y, w, h] in page points) belongs to one
 *   block: of the blocks its centre lies in (4 ‰ of slack), the one it
 *   covers most, on a tie the one the whole mark covers most;
 * - such a block is kept when its text shares words with the mark's quote,
 *   so a stray box (the space after a heading, saved with older marks)
 *   does not mark the heading. When no block's text agrees (the parser and
 *   the PDF spell a formula apart), the boxes alone decide.
 */
export function marksByBlock(
  blocks: readonly { readonly region: Region; readonly source: string }[],
  marks: readonly ReadingMark[],
  page: { readonly width: number; readonly height: number },
): ReadingMark[][] {
  const out = blocks.map((): ReadingMark[] => []),
    sources = blocks.map((b) => words(b.source));
  for (const m of marks) {
    const boxes = (m.pdf?.rects ?? []).map(
      ([rx, ry, rw, rh]) =>
        [
          (rx * 1000) / page.width,
          (ry * 1000) / page.height,
          ((rx + rw) * 1000) / page.width,
          ((ry + rh) * 1000) / page.height,
        ] as const,
    );
    const holds = (box: Region, [x0, y0, x1, y1]: Region) => {
      const cx = (box[0] + box[2]) / 2,
        cy = (box[1] + box[3]) / 2;
      return cx >= x0 - 4 && cx <= x1 + 4 && cy >= y0 - 4 && cy <= y1 + 4;
    };
    const covers = (box: Region, r: Region) =>
      Math.max(0, Math.min(box[2], r[2]) - Math.max(box[0], r[0])) *
      Math.max(0, Math.min(box[3], r[3]) - Math.max(box[1], r[1]));
    const total = blocks.map(({ region }) =>
      boxes.reduce(
        (sum, b) => sum + (holds(b, region) ? covers(b, region) : 0),
        0,
      ),
    );
    const owners = new Set<number>();
    for (const box of boxes) {
      let best = -1;
      blocks.forEach(({ region }, i) => {
        if (!holds(box, region)) return;
        const here = covers(box, region);
        if (best < 0) best = i;
        else {
          const there = covers(box, blocks[best]!.region);
          if (here > there || (here === there && total[i]! > total[best]!))
            best = i;
        }
      });
      if (best >= 0) owners.add(best);
    }
    const quote = m.kind === "region" ? "" : words(m.quote);
    const agreed = [...owners].filter((i) => shares(sources[i]!, quote));
    for (const i of agreed.length ? agreed : owners) out[i]!.push(m);
  }
  return out;
}
/** A block of a translated page as the context menu reads it (reading-experience 3.5). */
export interface TranslatedBlock {
  readonly page: number;
  readonly leafId: string;
  /** Where the block and its original stand on the page, 0–1000 page coordinates. */
  readonly region: Region;
  /** The original paragraph, as the parser wrote it. */
  readonly source: string;
}
const blockInfo = new WeakMap<Element, TranslatedBlock>();
/**
 * Where a part of a leaf set in two places stands in the leaf's
 * translation (characters, [start, end)): its aligned pairs are the ones
 * whose words lie there.
 */
const partOf = new WeakMap<Element, readonly [number, number]>();
/** The text a selection may begin in on the PDF: a translated page, or an original's text layer. */
const TEXT = ".ft-twin, .textLayer";
const elementOf = (node: Node) =>
  node instanceof Element ? node : node.parentElement;
/** The translated block an element of the page lies in, if any. */
export function translatedBlock(el: Element | null): {
  element: HTMLElement;
  block: TranslatedBlock;
} | null {
  const element = el?.closest<HTMLElement>(".ft-twin .ft-block[data-leaf-id]");
  const block = element ? blockInfo.get(element) : undefined;
  return element && block ? { element, block } : null;
}
/**
 * The original paragraph's words, for a quotation: the parser's text drawn
 * as the reading copy draws it (formulas by KaTeX), read without the
 * formulas' MathML.
 */
export function sourceText(source: string): string {
  const el = document.createElement("div");
  el.innerHTML = markdown.parseInline(source, { async: false }) as string;
  for (const m of el.querySelectorAll(".katex-mathml")) m.remove();
  return (el.textContent ?? "").replace(/\s+/gu, " ").trim();
}

/** A block's pairs as stored for its unit, when the block can use them (ADR 0076). */
function alignmentOf(
  page: FullTextPage,
  block: FullTextBlock,
): readonly DocumentAlignmentPair[] | null {
  const pairs = block.unit_id ? page.alignments?.[block.unit_id] : undefined;
  if (
    !pairs?.length ||
    !block.translation ||
    block.translation_start === undefined ||
    block.translation_end === undefined ||
    block.source_start === undefined ||
    block.source_end === undefined
  )
    return null;
  return pairs;
}
/** A mark drawn on a translated page's aligned words. */
interface TwinMark {
  readonly mark: ReadingMark;
  readonly ranges: readonly Range[];
}
/** Every translated page's drawn marks, by layer and page; painted as one. */
const twinMarks = new Set<Map<number, TwinMark[]>>();
function paintTwinMarks() {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const groups = new Map<string, Range[]>();
  for (const layer of twinMarks)
    for (const list of layer.values())
      for (const { mark, ranges } of list) {
        const name = `ft-mark-${mark.color}`;
        groups.set(name, [...(groups.get(name) ?? []), ...ranges]);
      }
  for (const color of ["yellow", "blue", "green", "red", "purple"]) {
    const list = groups.get(`ft-mark-${color}`);
    if (list?.length)
      CSS.highlights.set(`ft-mark-${color}`, new Highlight(...list));
    else CSS.highlights.delete(`ft-mark-${color}`);
  }
}
const underPoint = (ranges: readonly Range[], x: number, y: number) =>
  ranges.some((range) =>
    [...range.getClientRects()].some(
      (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom,
    ),
  );

/** What a mark says in its popover: its note, else its words. */
const said = (m: ReadingMark) => m.note.trim() || `“${m.quote.trim()}”`;
/**
 * The marks on a block of the translated page (reading-experience 3.5,
 * Owner 2026-11-30: “只画色线”): a 3 px bar in each mark's colour just
 * outside the block's left edge, as tall as the block, side by side 2 px
 * apart. A bar opens a popover with these marks' notes; “在原文里看” goes
 * to the mark's place on the original page.
 */
function bars(
  region: Region,
  inside: readonly ReadingMark[],
  onMark: (markId: string) => void,
) {
  const [x0, y0, , y1] = region,
    box = document.createElement("div");
  box.className = "ft-bars";
  Object.assign(box.style, {
    right: `calc(${100 - x0 / 10}% + 2px)`,
    top: `${y0 / 10}%`,
    height: `${(y1 - y0) / 10}%`,
  });
  for (const m of inside) {
    const bar = document.createElement("button");
    bar.type = "button";
    bar.className = "ft-bar";
    bar.dataset.color = m.color;
    bar.dataset.markId = m.mark_id;
    bar.setAttribute("aria-label", `批注：${said(m).slice(0, 60)}`);
    bar.setAttribute("aria-haspopup", "dialog");
    bar.onclick = () => notes(bar, inside, onMark);
    box.append(bar);
  }
  return box;
}
/** The popover of a block's marks, beside the bar pressed; it goes when it closes. */
function notes(
  bar: HTMLElement,
  inside: readonly ReadingMark[],
  onMark: (markId: string) => void,
) {
  document.querySelector(".ft-mark-pop")?.remove();
  const pop = document.createElement("div");
  pop.className = "ui-popover ft-mark-pop";
  pop.popover = "auto";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", `本段的 ${inside.length} 条批注`);
  for (const m of inside) {
    const item = document.createElement("div");
    item.className = "ft-mark-note";
    item.dataset.color = m.color;
    const text = document.createElement("p");
    text.textContent = said(m);
    if (!m.note.trim()) text.dataset.quote = "";
    const go = document.createElement("button");
    go.type = "button";
    go.className = "ft-mark-go";
    go.textContent = "在原文中查看";
    go.onclick = () => {
      pop.hidePopover();
      onMark(m.mark_id);
    };
    item.append(text, go);
    pop.append(item);
  }
  pop.addEventListener("toggle", (event) => {
    if ((event as ToggleEvent).newState === "closed") {
      pop.remove();
      if (document.activeElement === document.body && bar.isConnected)
        bar.focus();
    }
  });
  document.body.append(pop);
  pop.showPopover();
  // Beside the bar: to its left when there is room, else to its right.
  const at = bar.getBoundingClientRect(),
    size = pop.getBoundingClientRect();
  const left =
    at.left - size.width - 8 >= 8 ? at.left - size.width - 8 : at.right + 8;
  pop.style.left = `${Math.min(left, innerWidth - size.width - 8)}px`;
  pop.style.top = `${Math.max(8, Math.min(at.top, innerHeight - size.height - 8))}px`;
  pop.querySelector<HTMLElement>(".ft-mark-go")?.focus();
}
/**
 * The translated page beside each PDF page (ADR 0051, ADR 0083): the clean
 * PDF's page (the paper's own page with the translated lines' text
 * removed) drawn as the original is, and over it, on a layer with no
 * ground, the translation set in groups where the removed lines stood. A
 * page that could not be cleaned shows the original and says why. It
 * lives as long as one PDF mount; Reader feeds it pages, the layout, data
 * and marks.
 */
export function createFullTextLayer(
  container: () => HTMLElement | null,
  onMark: (markId: string) => void,
) {
  const views = new Map<number, PdfPageView>(),
    data = new Map<number, FullTextPage>(),
    /** The page data each twin was last laid out from. */
    drawn = new Map<number, FullTextPage | undefined>();
  let marks: readonly ReadingMark[] = [],
    mode: FullTextMode = "off",
    pageWidth = "",
    source: TranslatedPageSource = { state: "pending" },
    /** Stops listening to the pages' reader. */
    unlisten: (() => void) | null = null;
  /** Each drawn page's clean PDF, open while the page is drawn. */
  const cleanDocs = new Map<
    number,
    {
      key: string;
      doc: ReturnType<typeof acquireCleanPdf>["doc"];
      release: () => void;
    }
  >();
  /** Pages whose clean page could not be drawn: they show their original. */
  const broken = new Set<number>();
  const letClean = (n: number) => {
    cleanDocs.get(n)?.release();
    cleanDocs.delete(n);
  };
  /*
   * Scrolling draws pages again and again (a page comes into view, is drawn
   * sharp, leaves, comes back). A page's translation is set once and kept
   * while its data, the marks and the layout are the same; each group's
   * fitted size (in page points, the same at every zoom) is kept longer. A
   * new drawing of the page only draws its picture again, and only when
   * its size changed.
   */
  const built = new Map<
      number,
      {
        page: FullTextPage | undefined;
        marks: readonly ReadingMark[];
        /** What the page stood on: its state in the pages' reader, or the source. */
        basis: unknown;
      }
    >(),
    /** Each page's groups as fitted, by the page's layout key, page and words. */
    fitted = new Map<string, GroupFit[]>(),
    /** What each twin's picture is: the original copied, or the clean page drawn at a scale. */
    bases = new Map<
      number,
      | { kind: "original"; from: HTMLCanvasElement }
      | { kind: "clean"; scale: number; key: string }
    >(),
    /** A clean page being drawn, by page: newer drawings make it stale. */
    painting = new Map<number, { scale: number; cancel: () => void }>(),
    /** Whether each twin's translation is set (or has nothing to wait for). */
    contentReady = new Map<number, boolean>();
  /*
   * Spec 3.5: a selection stays on the translated pages or off them. Where
   * the press falls decides which text can be selected until the next
   * press: the translated blocks, or the original's text layers.
   */
  const pressed = (event: PointerEvent) => {
    const root = container(),
      target = event.target as Element | null;
    if (!root || !target?.closest || !root.contains(target)) return;
    const twin = !!target.closest(".ft-twin");
    if (twin === (root.dataset.selectIn === "twin")) return;
    if (twin) root.dataset.selectIn = "twin";
    else delete root.dataset.selectIn;
  };
  document.addEventListener("pointerdown", pressed, true);
  /*
   * Text that cannot be selected still lies inside a range that passes it:
   * dragged from an original page over its translated page, the browser
   * puts the selection's end past the page (in the spine), the translation
   * inside it. So the end is kept where it may be: on the kind of text the
   * selection began on (translated pages, or text layers), else at the edge
   * of the block of text it began in.
   */
  const keep = () => {
    const root = container(),
      s = getSelection();
    if (mode === "off" || !root || !s?.anchorNode || !s.focusNode) return;
    if (s.isCollapsed) return;
    const from = elementOf(s.anchorNode);
    const own = from && root.contains(from) && from.closest(TEXT);
    if (!own) return;
    const kind = own.classList.contains("ft-twin") ? ".ft-twin" : ".textLayer";
    const to = elementOf(s.focusNode);
    if (to && root.contains(to) && to.closest(kind)) return;
    const start = document.createRange();
    start.setStart(s.anchorNode, s.anchorOffset);
    const forward = start.comparePoint(s.focusNode, s.focusOffset) >= 0;
    // A translated page's text is its blocks; not its count of blocks left out.
    const blocks =
      kind === ".ft-twin"
        ? own.querySelectorAll(".ft-block[data-leaf-id]")
        : null;
    const edge = document.createRange();
    edge.selectNodeContents(
      blocks?.length ? blocks[forward ? blocks.length - 1 : 0]! : own,
    );
    s.setBaseAndExtent(
      s.anchorNode,
      s.anchorOffset,
      forward ? edge.endContainer : edge.startContainer,
      forward ? edge.endOffset : edge.startOffset,
    );
  };
  document.addEventListener("selectionchange", keep);
  // Copied from the original across a page break, the translated page the
  // selection passes stays out (spec 3.5); the menu's “复制” reads the same.
  const onCopy = (event: ClipboardEvent) => {
    const root = container(),
      s = getSelection();
    if (mode === "off" || !root || !event.clipboardData) return;
    if (!s?.rangeCount || s.isCollapsed) return;
    const range = s.getRangeAt(0);
    if (!root.contains(range.startContainer)) return;
    const text = originalPdfText(range);
    if (text === null) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  };
  document.addEventListener("copy", onCopy);
  /** This layer's marks drawn on aligned translated words, by page (ADR 0076). */
  const drawnMarks = new Map<number, TwinMark[]>();
  twinMarks.add(drawnMarks);
  /*
   * ADR 0076: each page's original chunks found on its text layer. A
   * block's text is found there first (its opening words); its chunks are
   * then looked for in order within it. Kept per text layer: a page drawn
   * anew has a new one.
   */
  const sourcePlaces = new Map<
    number,
    {
      layer: Element;
      count: number;
      byLeaf: Map<string, Map<string, Range | null>>;
    }
  >();
  const sourceChunks = (
    n: number,
    view: PdfPageView,
    page: FullTextPage,
    block: FullTextBlock,
  ): Map<string, Range | null> => {
    const count = view.text.childElementCount;
    let kept = sourcePlaces.get(n);
    if (!kept || kept.layer !== view.text || kept.count !== count) {
      kept = { layer: view.text, count, byLeaf: new Map() };
      sourcePlaces.set(n, kept);
    }
    const known = kept.byLeaf.get(block.leaf_id);
    // The text layer drawn anew keeps its element: its words are found again.
    if (known && [...known.values()].every((r) => !r || live(r))) return known;
    const out = new Map<string, Range | null>();
    kept.byLeaf.set(block.leaf_id, out);
    const pairs = alignmentOf(page, block);
    if (!pairs) return out;
    const start = block.source_start!,
      end = block.source_end!,
      at = utf8Indexer(block.source);
    const pieces: [number, number][] = [],
      keys: string[] = [];
    for (const pair of pairs)
      for (const [a, b] of pair.source) {
        const x = Math.max(a, start),
          y = Math.min(b, end);
        if (y <= x) continue;
        pieces.push([at(x - start), at(y - start)]);
        keys.push(`${x}|${y}`);
      }
    const index = indexText(view.text),
      whole = shownCanon(block.source),
      head = whole.slice(0, 32);
    let from = head.length >= 8 ? index.text.indexOf(head) : -1;
    if (from < 0 && head.length >= 8) {
      const near = locateText(head, index.text);
      if (near && near.sim >= PLACE) from = near.start;
    }
    // Not found on the text layer: its chunks are not shown (spec 3.5).
    if (from < 0) return out;
    const to = Math.min(
      index.text.length,
      from + Math.ceil(whole.length * 1.2) + 40,
    );
    placePieces(index, block.source, pieces, from, to).forEach((range, i) =>
      out.set(keys[i]!, range),
    );
    return out;
  };
  /**
   * A translated block's pairs (ADR 0076): its words in each pair found in
   * the block, the paired original words found on the original page's text
   * layer, in whichever block of the unit on this page holds them.
   */
  const alignTwinBlock = (
    el: HTMLElement,
    n: number,
    page: FullTextPage,
    block: FullTextBlock,
  ): AlignedPair[] => {
    const view = views.get(n),
      pairs = alignmentOf(page, block);
    if (!view || !pairs) return [];
    const translation = block.translation!,
      ts = block.translation_start!,
      te = block.translation_end!,
      at = utf8Indexer(translation);
    const pieces: [number, number][] = [],
      owners: number[] = [];
    // A part of a leaf set in two places holds only its own words.
    const [from, to] = partOf.get(el) ?? [0, translation.length];
    pairs.forEach((pair, k) => {
      for (const [a, b] of pair.translation) {
        const x = Math.max(a, ts),
          y = Math.min(b, te);
        if (y <= x) continue;
        const p = Math.max(at(x - ts), from),
          q = Math.min(at(y - ts), to);
        if (q <= p) continue;
        pieces.push([p, q]);
        owners.push(k);
      }
    });
    const sides = pairs.map(() => ({
      source: [] as Range[],
      translation: [] as Range[],
    }));
    placePieces(
      indexRoots([el], (t) => !!t.parentElement?.closest(".katex-mathml")),
      translation,
      pieces,
    ).forEach((range, i) => {
      if (range) sides[owners[i]!]!.translation.push(range);
    });
    const unit = page.blocks.filter(
      (b) => b.unit_id === block.unit_id && alignmentOf(page, b),
    );
    sides.forEach((side, k) => {
      if (!side.translation.length) return;
      for (const [a, b] of pairs[k]!.source)
        for (const other of unit) {
          const x = Math.max(a, other.source_start!),
            y = Math.min(b, other.source_end!);
          if (y <= x) continue;
          const range = sourceChunks(n, view, page, other).get(`${x}|${y}`);
          if (range) side.source.push(range);
        }
    });
    return sides.filter((s) => s.source.length && s.translation.length);
  };
  /** The page's aligned blocks offer their pairs again (its text layer may be new). */
  const offerAligned = (n: number, twin: HTMLElement, page: FullTextPage) => {
    for (const el of twin.querySelectorAll<HTMLElement>(
      ".ft-block[data-leaf-id]",
    )) {
      const block = page.blocks.find((b) => b.leaf_id === el.dataset.leafId);
      setAligned(
        el,
        block && alignmentOf(page, block)
          ? () => alignTwinBlock(el, n, page, block)
          : null,
      );
    }
  };
  // 对看 (spec 3.5): with the original and the translated page side by side,
  // the pair under the pointer on both; over the original's words, the pairs
  // of that page's translated blocks.
  let stopFollow: (() => void) | null = null;
  const follow = () => {
    const root = container();
    if (stopFollow || !root) return;
    stopFollow = followPairs(root, (target) => {
      if (mode !== "pair") return null;
      const block = target.closest(".ft-twin .ft-block[data-leaf-id]");
      if (block) return alignedPairs(block);
      const twin = target
        .closest(".textLayer")
        ?.closest(".reading-pdf-page")
        ?.querySelector(":scope > .ft-twin");
      if (!twin) return null;
      return [...twin.querySelectorAll(".ft-block[data-leaf-id]")].flatMap(
        (b) => alignedPairs(b) ?? [],
      );
    });
  };
  // A drawn mark on the translated words opens its note (spec 3.5).
  const clicked = (event: MouseEvent) => {
    const root = container(),
      target = event.target as Element | null;
    if (mode === "off" || !root || !target?.closest) return;
    const twin = target.closest<HTMLElement>(".ft-twin");
    if (!twin || !root.contains(twin) || !getSelection()?.isCollapsed) return;
    const n = Number(
      twin.closest<HTMLElement>("[data-pdf-page]")?.dataset.pdfPage,
    );
    const hit = (drawnMarks.get(n) ?? []).filter((m) =>
      underPoint(m.ranges, event.clientX, event.clientY),
    );
    if (!hit.length) return;
    const anchor =
      target.closest<HTMLElement>(".ft-block") ?? (target as HTMLElement);
    notes(
      anchor,
      hit.map((m) => m.mark),
      onMark,
    );
  };
  document.addEventListener("click", clicked);
  /** Ready once its picture and its translation are both in place. */
  const settle = (n: number, twin: HTMLElement) => {
    twin.dataset.state =
      contentReady.get(n) && bases.has(n) ? "ready" : "pending";
  };
  const stopPainting = (n: number) => {
    painting.get(n)?.cancel();
    painting.delete(n);
  };
  const clear = (view: PdfPageView) => {
    const gone = view.element.querySelector<HTMLElement>(":scope > .ft-twin");
    if (gone) {
      unlaid.delete(gone);
      sized.unobserve(gone);
      gone.remove();
    }
    drawn.delete(view.page);
    built.delete(view.page);
    bases.delete(view.page);
    contentReady.delete(view.page);
    stopPainting(view.page);
    letClean(view.page);
    sourcePlaces.delete(view.page);
    if (drawnMarks.delete(view.page)) paintTwinMarks();
  };
  /**
   * What page `n` of the translation is drawn on: the clean page; the
   * original (the page could not be cleaned, or the layout could not be
   * had); or nothing yet, while the layout and the clean PDF are read.
   */
  const kindOf = (n: number) => {
    if (source.state === "pending")
      return { kind: "pending" as const, basis: source };
    if (source.state === "failed")
      return {
        kind: "original" as const,
        note: KEPT_NOTE.other,
        reason: source.reason,
        basis: source,
      };
    const state: TranslatedPageState = source.pages.page(n);
    if (state.state === "pending")
      return { kind: "pending" as const, basis: state };
    if (state.state === "failed")
      return {
        kind: "original" as const,
        note: KEPT_NOTE.other,
        reason: state.reason,
        basis: state,
      };
    const layout = state.layout;
    if (layout.status !== "ok" || !state.pdf || broken.has(n))
      return {
        kind: "original" as const,
        note:
          layout.status === "no-text-layer"
            ? KEPT_NOTE["no-text-layer"]
            : KEPT_NOTE.other,
        reason: broken.has(n)
          ? "clean-page-unreadable"
          : (layout.reason ?? layout.status),
        basis: state,
      };
    return {
      kind: "clean" as const,
      layout,
      key: state.key,
      pdf: state.pdf,
      basis: state,
    };
  };
  /** Puts a finished picture under the twin's other layers. */
  const setPicture = (twin: HTMLElement, canvas: HTMLCanvasElement) => {
    const was = twin.querySelector(":scope > canvas");
    if (was) {
      if (was !== canvas) was.replaceWith(canvas);
    } else twin.prepend(canvas);
  };
  /** The original page's drawing, copied: a page that keeps its original. */
  const copyOriginal = (n: number, view: PdfPageView, twin: HTMLElement) => {
    stopPainting(n);
    const from =
      view.element.querySelector<HTMLCanvasElement>(":scope > canvas");
    const was = bases.get(n);
    if (!from || !from.width) return;
    if (was?.kind === "original" && was.from === from) return;
    const canvas = document.createElement("canvas");
    canvas.dataset.base = "original";
    canvas.width = from.width;
    canvas.height = from.height;
    canvas.getContext("2d")?.drawImage(from, 0, 0);
    setPicture(twin, canvas);
    bases.set(n, { kind: "original", from });
  };
  /**
   * The clean page, drawn by PDF.js at the original page's scale and the
   * screen's density (as `reading/pdf.ts` draws it). A drawing at another
   * scale replaces the picture in one step once it is done.
   */
  const paintClean = (
    n: number,
    view: PdfPageView,
    twin: HTMLElement,
    width: number,
    key: string,
    pdf: Uint8Array,
  ) => {
    const scale = width / view.width;
    // The page's own one-page clean PDF, opened while it is drawn.
    let open = cleanDocs.get(n);
    if (open && open.key !== key) {
      letClean(n);
      stopPainting(n);
      open = undefined;
    }
    if (!open) {
      open = { key, ...acquireCleanPdf(`${key}:${n}`, pdf) };
      cleanDocs.set(n, open);
    }
    const was = bases.get(n);
    if (
      was?.kind === "clean" &&
      was.key === key &&
      Math.abs(was.scale - scale) < 1e-6
    )
      return;
    if (painting.get(n)?.scale === scale) return;
    stopPainting(n);
    const doc = open.doc;
    let stopped = false;
    let task: { cancel(): void } | null = null;
    painting.set(n, {
      scale,
      cancel: () => {
        stopped = true;
        task?.cancel();
      },
    });
    void (async () => {
      try {
        // A page more in view and not ready yet is drawn first: PDF.js
        // paints on this thread, between the steps that set that page.
        for (let waited = 0; waited < BEHIND_MS && behind(n); waited += 30) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          if (stopped) return;
        }
        const pdf = await doc;
        if (stopped) return;
        const p = await pdf.getPage(1);
        if (stopped) return;
        const viewport = p.getViewport({ scale }),
          ratio = Math.min(devicePixelRatio || 1, 2),
          canvas = document.createElement("canvas");
        canvas.dataset.base = "clean";
        canvas.width = Math.ceil(viewport.width * ratio);
        canvas.height = Math.ceil(viewport.height * ratio);
        const render = p.render({
          canvas,
          viewport,
          ...(ratio === 1 ? {} : { transform: [ratio, 0, 0, ratio, 0, 0] }),
        });
        task = render;
        await render.promise;
        if (stopped || !twin.isConnected) return;
        painting.delete(n);
        setPicture(twin, canvas);
        bases.set(n, { kind: "clean", scale, key });
        settle(n, twin);
      } catch {
        if (stopped) return;
        // The clean page cannot be drawn: the original, said so.
        painting.delete(n);
        built.delete(n);
        broken.add(n);
        letClean(n);
        draw(n);
      }
    })();
  };
  /** The note of a page that keeps its original: what it says, and why on hover. */
  const keptNote = (twin: HTMLElement, note: string, reason: string) => {
    const el = document.createElement("div");
    el.className = "ft-kept";
    el.setAttribute("role", "note");
    el.textContent = note;
    el.title = `${note}（${reason}）`;
    twin.append(el);
  };
  /**
   * The page's translation set by its layout (spec 9.10 “浏览器排版”):
   * each group a box at its place in a layer as large as the page in
   * points, scaled with the page; its items at their originals' places. Returns the
   * blocks set, with what marks and menus read of them.
   */
  const setGroups = (
    n: number,
    twin: HTMLElement,
    page: FullTextPage,
    layout: TranslatedPageLayoutPage,
    key: string,
    /** Whether this drawing of the page still stands. */
    alive: () => boolean,
    /** What an earlier drawing left on the page, taken off when this one is put on. */
    stale: readonly Element[],
  ) => {
    const [w, h] = layout.size;
    const flow = document.createElement("div");
    flow.className = "ft-flow";
    Object.assign(flow.style, { width: `${w}px`, height: `${h}px` });
    const byLeaf = new Map(
      page.blocks.flatMap((b) =>
        b.translation ? [[b.leaf_id, b] as const] : [],
      ),
    );
    const placed: {
      el: HTMLElement;
      block: FullTextBlock;
      region: Region;
      group: HTMLElement;
      item: TranslatedPageItem;
    }[] = [];
    const sets: GroupSet[] = [];
    const words: string[] = [];
    layout.groups.forEach((group, gi) => {
      const items: SetItem[] = group.items.flatMap((item) => {
        const block = byLeaf.get(item.leaf_id);
        // A leaf set in two places (spec 9.10, translated-page-v4): each
        // part its own words, its colour runs found in them alone.
        const part = item.translation ?? null;
        return block
          ? [
              {
                item,
                translation: part ?? block.translation!,
                original:
                  item.color_runs?.length && part === null
                    ? sourceText(block.source)
                    : undefined,
                unit: block.unit_id,
                type: block.type,
              },
            ]
          : [];
      });
      if (!items.length) return;
      const sizes = items.map(({ item }) => baseSize(item, layout));
      const { element, blocks } = groupElement(group, items);
      flow.append(element);
      sets.push({ element, group, items, sizes });
      words.push(String(gi), ...items.map((i) => i.translation));
      items.forEach(({ item }, i) => {
        const el = blocks[i]!,
          block = byLeaf.get(item.leaf_id)!,
          region = linesRegion(item, layout.size);
        el.dataset.type = block.type;
        el.dataset.role = block.role;
        const part = item.translation ?? null;
        if (part !== null) {
          const at = block.translation!.indexOf(part);
          if (at >= 0) partOf.set(el, [at, at + part.length]);
        }
        blockInfo.set(el, {
          page: n,
          leafId: block.leaf_id,
          region,
          source: block.source,
        });
        placed.push({ el, block, region, group: element, item });
      });
    });
    // The page's groups are fitted together (spec 9.10: one coefficient for
    // the page); a fit found before is written again as it was.
    const fitKey = [key, n, ...words].join("\u0000");
    const dots = document.createElement("div");
    dots.className = "ft-dots";
    const mark = (fits: readonly GroupFit[]) => {
      dots.replaceChildren();
      sets.forEach((set, i) => {
        const fit = fits[i]!;
        if (!fit.overflow) {
          delete set.element.dataset.overflow;
          return;
        }
        set.element.dataset.overflow = "true";
        // Spec 9.10: a small dot outside the page's right edge, level with
        // the group's first line; what it means on hover.
        const first = set.items[0]!.item.lines[0];
        const y = first ? (first[1] + first[3]) / 2 : set.group.box[1];
        const dot = document.createElement("span");
        dot.className = "ft-overflow-dot";
        dot.title = OVERFLOW_NOTE;
        dot.setAttribute("role", "img");
        dot.setAttribute("aria-label", OVERFLOW_NOTE);
        dot.dataset.leafId = set.items[0]!.item.leaf_id;
        dot.style.top = `${((y / h) * 100).toFixed(3)}%`;
        dots.append(dot);
      });
    };
    const put = () => {
      for (const el of stale) el.remove();
      twin.append(flow, dots);
    };
    const known = fitted.get(fitKey);
    if (known && known.length === sets.length) {
      sets.forEach((set, i) => refitGroup(set, known[i]!));
      mark(known);
      put();
      return {
        placed,
        flow,
        ready: null,
        forget: () => fitted.delete(fitKey),
        facesIn: () => true,
      };
    }
    // Set a step at a time between the browser's other work (see `fitLater`);
    // put on the page once set, in place of what was there.
    // The page's faces in first (`facesFor`), so it is set once.
    let facesIn = false;
    const ready = facesFor(sets)
      .then((all) => {
        facesIn = all;
        return alive() ? fitLater(n, alive, fitPageSteps(sets)) : null;
      })
      .then((got) => {
        if (!got || !alive()) return false;
        fitted.set(fitKey, got);
        mark(got);
        put();
        return true;
      });
    return {
      placed,
      flow,
      ready,
      forget: () => fitted.delete(fitKey),
      facesIn: () => facesIn,
    };
  };
  /**
   * Lays the page's links once they are read (reading-experience 3.5
   * “译文页上的链接”): over a page that keeps its original (`layout`
   * null) where they are; otherwise on the translation's words. A newer
   * drawing of the page (its layer gone) takes the place of this one.
   */
  const layLinks = (
    twin: HTMLElement,
    view: PdfPageView,
    layout: TranslatedPageLayoutPage | null,
    placed: readonly { el: HTMLElement; item: TranslatedPageItem }[],
    flow: HTMLElement | null,
  ) => {
    const links = view.links;
    if (!links) return;
    const owner = flow ?? twin.querySelector(":scope > .ft-kept");
    void links
      .list()
      .then((list) => {
        if (!owner?.isConnected || !twin.isConnected) return;
        twin.querySelector(":scope > .pdf-links")?.remove();
        flow?.querySelector(":scope > .pdf-links")?.remove();
        if (!list.length) return;
        const made = layTwinLinks({
          view,
          list,
          size: layout?.size ?? [view.width, view.height],
          items: placed,
          flow,
          kept: !layout,
        });
        if (made.page.childElementCount) twin.append(made.page);
        if (made.flow?.childElementCount) flow!.append(made.flow);
        // The translation not laid out yet (its page out of view): its
        // links are laid as soon as it is, not on the page's next build.
        if (made.deferred) {
          unlaid.set(twin, () => layLinks(twin, view, layout, placed, flow));
          sized.observe(twin);
        }
      })
      .catch(() => undefined);
  };
  /** Translated pages whose links wait for the page to be laid out. */
  const unlaid = new Map<HTMLElement, () => void>();
  const sized = new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      const lay = unlaid.get(target as HTMLElement);
      if (!lay || !contentRect.width || !target.isConnected) continue;
      unlaid.delete(target as HTMLElement);
      sized.unobserve(target);
      lay();
    }
  });
  const draw = (n: number) => {
    const view = views.get(n);
    if (!view || !view.element.isConnected) return;
    if (mode === "off") return clear(view);
    // Read before anything is written: no layout forced in between.
    const width = view.element.clientWidth;
    let twin = view.element.querySelector<HTMLElement>(":scope > .ft-twin");
    if (!twin) {
      twin = document.createElement("div");
      twin.className = "ft-twin";
      twin.setAttribute("aria-label", `第 ${n} 页译文`);
      view.element.append(twin);
    }
    const reserved = `${width + GAP}px`;
    if (reserved !== pageWidth) {
      pageWidth = reserved;
      container()?.style.setProperty("--ft-page-width", reserved);
    }
    twin.style.setProperty("--ft-scale", String(width / view.width));
    const what = kindOf(n);
    const layout = what.kind === "clean" ? what.layout : null;
    // The picture underneath, drawn again only when the page's size changed.
    // A page not ready shows neither an older drawing nor its original.
    if (what.kind === "pending") {
      stopPainting(n);
      twin.querySelector(":scope > canvas")?.remove();
      bases.delete(n);
    } else if (what.kind === "original") {
      letClean(n);
      copyOriginal(n, view, twin);
    } else paintClean(n, view, twin, width, what.key, what.pdf);
    const flowScale = layout ? width / layout.size[0] : 1;
    twin.style.setProperty("--ft-flow-scale", String(flowScale));
    const page = data.get(n);
    drawn.set(n, page);
    follow();
    const before = built.get(n);
    if (
      before &&
      before.page === page &&
      before.marks === marks &&
      before.basis === what.basis
    ) {
      if (page && layout) offerAligned(n, twin, page);
      settle(n, twin);
      return;
    }
    const stale = [
      ...twin.querySelectorAll(
        ":scope > :is(.ft-flow, .ft-dots, .ft-bars, .ft-unplaced, .ft-kept, .ft-region-mark, .pdf-links)",
      ),
    ];
    const token = { page, marks, basis: what.basis };
    built.set(n, token);
    const alive = () => built.get(n) === token && twin.isConnected;
    if (what.kind !== "clean" || !page) for (const el of stale) el.remove();
    if (what.kind !== "clean") {
      if (drawnMarks.delete(n)) paintTwinMarks();
      contentReady.set(n, what.kind === "original");
      if (what.kind === "original") {
        keptNote(twin, what.note, what.reason);
        // The original kept whole: its links where they are.
        layLinks(twin, view, null, [], null);
      }
      settle(n, twin);
      return;
    }
    const cleanLayout = what.layout;
    // A page whose layout sets nothing waits for no translation.
    const needed =
      cleanLayout.groups.length > 0 || cleanLayout.unplaced.length > 0;
    if (!page) {
      if (drawnMarks.delete(n)) paintTwinMarks();
      contentReady.set(n, !needed);
      settle(n, twin);
      return;
    }
    const { placed, flow, ready, forget, facesIn } = setGroups(
      n,
      twin,
      page,
      cleanLayout,
      what.key,
      alive,
      stale,
    );
    const finish = (view: PdfPageView) => {
      // The page's links on the words they stand on (spec 3.5).
      const relink = () => layLinks(twin, view, cleanLayout, placed, flow);
      relink();
      // A mark running on to the next page marks the blocks there too: each
      // page reads the mark's line boxes on that page.
      const pageMarks = marks.flatMap((m): ReadingMark[] => {
        if (!m.pdf) return [];
        if (m.pdf.page === n) return [m];
        const next = m.pdf.continued;
        return next?.page === n && m.kind !== "region"
          ? [
              {
                ...m,
                pdf: { sha256: m.pdf.sha256, page: n, rects: next.rects },
              },
            ]
          : [];
      });
      const marked = marksByBlock(
        placed.map((p) => ({ region: p.region, source: p.block.source })),
        pageMarks,
        view,
      );
      offerAligned(n, twin, page);
      // Where each marked block is set, in 0–1000 page coordinates: its bars
      // stand beside the translation, as tall as it is set.
      const [pw, ph] = cleanLayout.size;
      const setBox = (el: HTMLElement, group: HTMLElement): Region => {
        const left = group.offsetLeft,
          top = group.offsetTop + el.offsetTop;
        return [
          (left / pw) * 1000,
          (top / ph) * 1000,
          ((left + group.offsetWidth) / pw) * 1000,
          ((top + el.offsetHeight) / ph) * 1000,
        ];
      };
      // ADR 0076, spec 3.5: a mark on an aligned block is drawn under the
      // translated words paired with the original words it covers; a mark
      // drawn there no more has the block's bar, which stays for the rest.
      const drawnHere: TwinMark[] = [];
      const withMarks = placed.flatMap((p, i) =>
        marked[i]!.length ? [{ ...p, inside: marked[i]! }] : [],
      );
      const box = withMarks.some((w) => alignmentOf(page, w.block))
        ? view.element.getBoundingClientRect()
        : null;
      const scale = box ? box.width / view.width : 1;
      for (const { el, inside, block, group } of withMarks) {
        const pairs = box && alignmentOf(page, block) ? alignedPairs(el) : null;
        const rest = inside.filter((m) => {
          if (!pairs?.length || m.kind !== "highlight" || !m.pdf) return true;
          const rects = m.pdf.rects;
          const covered = (source: Range) =>
            [...source.getClientRects()].some((r) => {
              const x = ((r.left + r.right) / 2 - box!.left) / scale,
                y = ((r.top + r.bottom) / 2 - box!.top) / scale;
              return rects.some(
                ([rx, ry, rw, rh]) =>
                  x >= rx - 1 &&
                  x <= rx + rw + 1 &&
                  y >= ry - 1 &&
                  y <= ry + rh + 1,
              );
            });
          const ranges = pairedWith(pairs, covered);
          if (!ranges.length) return true;
          drawnHere.push({ mark: m, ranges });
          return false;
        });
        if (!rest.length) continue;
        el.dataset.marks = String(rest.length);
        twin.append(bars(setBox(el, group), rest, onMark));
      }
      if (drawnHere.length) drawnMarks.set(n, drawnHere);
      else drawnMarks.delete(n);
      paintTwinMarks();
      // A face still on its way sets with the fallback's widths: set again
      // once the page's fonts are in, the bars and links with it. (A page
      // whose own faces came before it was set is not set again for faces
      // another page is waiting for.)
      if (!facesIn() && document.fonts && document.fonts.status !== "loaded")
        void document.fonts.ready.then(() => {
          if (!alive()) return;
          forget();
          built.delete(n);
          draw(n);
        });
      // Region marks keep their box on the translated page.
      for (const m of pageMarks)
        if (m.kind === "region" && m.pdf)
          for (const [rx, ry, rw, rh] of m.pdf.rects) {
            const mark = document.createElement("div");
            mark.className = "ft-region-mark";
            mark.dataset.color = m.color;
            Object.assign(mark.style, {
              left: `${(rx / view.width) * 100}%`,
              top: `${(ry / view.height) * 100}%`,
              width: `${(rw / view.width) * 100}%`,
              height: `${(rh / view.height) * 100}%`,
            });
            twin.append(mark);
          }
      // Blocks with a translation the layout could not place (spec 9.10):
      // their original stays printed; the count is marked, the words on hover.
      // Words inside a figure, none of them on the original page's text
      // layer, stay in the figure unmarked.
      const set = new Set(placed.map((p) => p.block.leaf_id));
      let printed: PrintedText | null = null;
      const unplaced = page.blocks.filter((b) => {
        if (!b.translation || set.has(b.leaf_id)) return false;
        printed ??= printedText(
          [...view.text.querySelectorAll("span")]
            .filter((s) => !s.querySelector("span"))
            .map((s) => s.textContent ?? "")
            .join(" "),
        );
        return inPrint(b.source, printed);
      });
      if (unplaced.length) {
        const badge = document.createElement("div");
        badge.className = "ft-unplaced";
        badge.textContent = `${unplaced.length} 段未放置`;
        badge.title = unplaced.map((b) => b.translation).join("\n\n");
        twin.append(badge);
      }
      contentReady.set(n, true);
      settle(n, twin);
    };
    // A page set anew keeps what it showed until the new setting is put on;
    // a page with nothing yet says it is being prepared.
    if (ready) {
      if (!stale.some((el) => el.classList.contains("ft-flow")))
        contentReady.set(n, false);
      settle(n, twin);
      void ready.then((ok) => {
        // The PDF page may have been drawn again meanwhile: the latest.
        if (ok && alive()) finish(views.get(n) ?? view);
      });
    } else finish(view);
  };
  /*
   * Spec 9.10 and the Owner's “滚动不卡”: pages are set a step at a time
   * (one measurement of one group), each step in a task of its own, the
   * page most in view first; the browser draws and scrolls in between.
   */
  const fitting: {
    n: number;
    /** When it was queued (`Date.now()`). */
    since: number;
    alive: () => boolean;
    steps: Generator<void, GroupFit[], void>;
    done: (fits: GroupFit[] | null) => void;
  }[] = [];
  let fittingRuns = false;
  /*
   * Each step in a task of its own, queued behind what came in meanwhile:
   * the clean page's PDF.js messages from its worker, input, drawing. (A
   * continuation given priority over them, `scheduler.yield`, held the
   * clean page back until the whole page was set.)
   */
  const turns: (() => void)[] = [];
  let channel: MessageChannel | null = null;
  const yieldToMain = () =>
    new Promise<void>((resolve) => {
      if (!channel) {
        channel = new MessageChannel();
        channel.port1.onmessage = () => turns.shift()?.();
      }
      turns.push(resolve);
      channel.port2.postMessage(null);
    });
  const runFitting = async () => {
    if (fittingRuns) return;
    fittingRuns = true;
    try {
      while (fitting.length) {
        for (let i = fitting.length - 1; i >= 0; i--)
          if (!fitting[i]!.alive()) fitting.splice(i, 1)[0]!.done(null);
        if (!fitting.length) break;
        const job = fitting
          .slice()
          .sort((a, b) => shown(b.n) - shown(a.n) || a.n - b.n)[0]!;
        // A page more in view still on its way (its words or faces not in
        // yet) is set first: this one waits for it, for up to BEHIND_MS.
        if (behind(job.n) && Date.now() - job.since < BEHIND_MS) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          continue;
        }
        try {
          const step = job.steps.next();
          if (step.done) {
            fitting.splice(fitting.indexOf(job), 1);
            job.done(step.value);
          }
        } catch {
          fitting.splice(fitting.indexOf(job), 1);
          job.done(null);
        }
        await yieldToMain();
      }
    } finally {
      fittingRuns = false;
    }
  };
  const fitLater = (
    n: number,
    alive: () => boolean,
    steps: Generator<void, GroupFit[], void>,
  ) =>
    new Promise<GroupFit[] | null>((done) => {
      fitting.push({ n, since: Date.now(), alive, steps, done });
      void runFitting();
    });
  /**
   * Whether a page more in view than page `n` is still being made ready:
   * its translated page comes first (its clean page drawn and its type set
   * before page `n`'s clean page is drawn).
   */
  const behind = (n: number) => {
    const mine = shown(n);
    for (const [m, view] of views)
      if (
        m !== n &&
        shown(m) > mine &&
        view.element.querySelector<HTMLElement>(":scope > .ft-twin")?.dataset
          .state === "pending"
      )
        return true;
    return false;
  };
  /** The pages drawn, the one most in view first (then by number). */
  const inView = () =>
    [...views.keys()].sort((a, b) => shown(b) - shown(a) || a - b);
  /** How much of page `n` is in view, in pixels of height. */
  const shown = (k: number) => {
    const r = views.get(k)?.element.getBoundingClientRect();
    return r
      ? Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0))
      : 0;
  };
  /** Takes the pages' reader, listening to it; the pages of the one before go. */
  const takeSource = (next: TranslatedPageSource) => {
    const was = source;
    source = next;
    unlisten?.();
    unlisten = null;
    if (
      was.state === "pages" &&
      next.state === "pages" &&
      was.pages === next.pages
    )
      return;
    for (const n of [...painting.keys()]) stopPainting(n);
    for (const [n, base] of bases) if (base.kind === "clean") bases.delete(n);
    for (const n of [...cleanDocs.keys()]) letClean(n);
    broken.clear();
    if (next.state === "pages") {
      // PDF.js and its worker made ready while the first pages are read.
      warmCleanPdf();
      // A page read (or failed) is drawn as soon as it is in.
      unlisten = next.pages.subscribe((pages) => {
        for (const n of pages) if (views.has(n)) drawSoon(n);
      });
    }
  };
  /*
   * Pages read together (a window of four) are drawn one at a time, the
   * first first, each in a task of its own: setting a page takes a while,
   * and the first page's clean page is drawn (in PDF.js's worker) while the
   * next is set.
   */
  const soon = new Set<number>();
  let soonTimer: ReturnType<typeof setTimeout> | null = null;
  const drawSoon = (n: number) => {
    soon.add(n);
    // A moment for the pages read together to come in together.
    soonTimer ??= setTimeout(drawNext, 30);
  };
  let held = 0;
  const drawNext = () => {
    soonTimer = null;
    if (!soon.size) return;
    // A clean page being drawn (PDF.js paints on this thread) goes first,
    // for up to about a second.
    if (painting.size && held++ < 50) {
      soonTimer = setTimeout(drawNext, 20);
      return;
    }
    held = 0;
    // The page most in view first, then the one before the others.
    const n = [...soon].sort((a, b) => shown(b) - shown(a) || a - b)[0]!;
    soon.delete(n);
    if (views.has(n)) draw(n);
    if (soon.size) soonTimer = setTimeout(drawNext, 0);
  };
  return {
    /** A PDF page was drawn (again): its translated page follows it. */
    page(view: PdfPageView) {
      views.set(view.page, view);
      // Only drawn pages keep a picture; pages scrolled away let theirs go.
      for (const [n, v] of views)
        if (n !== view.page && !v.element.dataset.rendered) {
          v.element.querySelector(":scope > .ft-twin canvas")?.remove();
          bases.delete(n);
          stopPainting(n);
          letClean(n);
          views.delete(n);
        }
      draw(view.page);
    },
    setPages(pages: ReadonlyMap<number, FullTextPage>) {
      data.clear();
      for (const [index, page] of pages) data.set(index + 1, page);
      // Pages come back one by one: only a page whose translation changed is
      // laid out again, not every page drawn so far.
      for (const n of inView())
        if (drawn.get(n) !== data.get(n) || !drawn.has(n)) draw(n);
    },
    /** The layout and the clean PDF (ADR 0083), or why there are none. */
    setLayout(next: TranslatedPageSource) {
      if (next === source) return;
      takeSource(next);
      for (const n of inView()) draw(n);
    },
    setMarks(next: readonly ReadingMark[]) {
      marks = next;
      if (mode !== "off") for (const n of inView()) draw(n);
    },
    setMode(next: FullTextMode) {
      if (next === mode) return;
      mode = next;
      const root = container();
      if (root) {
        if (next === "off") delete root.dataset.fulltext;
        else root.dataset.fulltext = next;
      }
      for (const n of inView()) draw(n);
    },
    destroy() {
      stopFollow?.();
      stopFollow = null;
      document.removeEventListener("click", clicked);
      twinMarks.delete(drawnMarks);
      drawnMarks.clear();
      paintTwinMarks();
      sourcePlaces.clear();
      document.removeEventListener("pointerdown", pressed, true);
      document.removeEventListener("selectionchange", keep);
      document.removeEventListener("copy", onCopy);
      for (const view of views.values()) clear(view);
      views.clear();
      data.clear();
      drawn.clear();
      fitted.clear();
      for (const job of fitting.splice(0)) job.done(null);
      for (const go of turns.splice(0)) go();
      channel?.port1.close();
      channel = null;
      soon.clear();
      if (soonTimer) clearTimeout(soonTimer);
      soonTimer = null;
      unlisten?.();
      unlisten = null;
      for (const n of [...cleanDocs.keys()]) letClean(n);
      sized.disconnect();
      unlaid.clear();
      const root = container();
      if (root) {
        delete root.dataset.fulltext;
        delete root.dataset.selectIn;
      }
    },
  };
}
export type FullTextLayer = ReturnType<typeof createFullTextLayer>;
