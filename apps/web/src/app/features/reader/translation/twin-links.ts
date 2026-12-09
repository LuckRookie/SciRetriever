import type { TranslatedPageItem } from "@sciretriever/contracts";
import type { PdfPageLink, PdfPageView } from "../../../../reading/contract.js";

/**
 * Links on the translated page (reading-experience 3.5 “译文页上的链接”):
 * the original page's link annotations, laid where their words stand on
 * the translated page. A link over print the clean page keeps stays where
 * it is; a link over a translated item's lines is laid on the same words
 * in its translation, or on the whole item when it covers most of the
 * item's lines; a link found nowhere is not laid. The anchors come from
 * the PDF view's links, so they preview, jump, open and take the menu as
 * the original page's own do.
 */
type Box = readonly [number, number, number, number];
/** A placed item, as the links read it. */
export interface LinkItem {
  readonly item: TranslatedPageItem;
  readonly el: HTMLElement;
}
const area = (b: Box) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const overlap = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
/** A link counts as on an item when this share of its box lies on the item's lines. */
const ON_ITEM = 0.3;
/** A link touching this share of an item's lines makes the whole item the link. */
const WHOLE = 0.8;
/**
 * A link box touches a line when it overlaps it across and by this share
 * of the line's height: a link box is taller than the glyphs and grazes
 * the lines above and below by a point or so.
 */
const TOUCH = 0.3;
/** Points of slack for a link to start at an item's start. */
const START = 2;
/** The item a link lies on, by the share of its box on the item's lines; null over kept print. */
export function itemUnder<T extends { item: TranslatedPageItem }>(
  box: Box,
  items: readonly T[],
): T | null {
  const own = area(box);
  if (!own) return null;
  let best: T | null = null,
    most = 0;
  for (const it of items) {
    const on = it.item.lines.reduce((s, l) => s + overlap(box, l), 0);
    if (on > most) {
      most = on;
      best = it;
    }
  }
  return most >= own * ON_ITEM ? best : null;
}
const touches = (box: Box, line: Box) =>
  Math.min(box[2], line[2]) > Math.max(box[0], line[0]) &&
  Math.min(box[3], line[3]) - Math.max(box[1], line[1]) >=
    (line[3] - line[1]) * TOUCH;
/**
 * Whether a link touches most of an item's lines (spec 3.5: counted by
 * lines, a line counting when the link meets it): the whole item is then
 * the link.
 */
export function coversItem(box: Box, item: TranslatedPageItem): boolean {
  const lines = item.lines.filter((l) => area(l) > 0);
  if (!lines.length) return false;
  return lines.filter((l) => touches(box, l)).length >= lines.length * WHOLE;
}
/**
 * Whether a link starts at an item's hanging label (“A”, “C.1”, a list's
 * number): it is the item's own link, as a contents entry's on its title
 * is, and its words are not looked for piece by piece. A link at the start
 * of an item without a label (a citation opening a line) is not.
 */
export function startsItem(box: Box, item: TranslatedPageItem): boolean {
  const first = item.lines[0];
  return (
    !!first &&
    item.hang_x - item.first_x >= 1 &&
    touches(box, first) &&
    box[0] <= item.first_x + START
  );
}
/** Text compared alike on both pages: compatibility forms, no blanks. */
export const linkKey = (s: string) => s.normalize("NFKC").replace(/\s+/gu, "");
/** A numbering in a link's words: a number (“4”, “3.2”, “29”) or a letter standing alone (“C”, “C.1”). */
const NUMBERING =
  /\p{N}+(?:\.\p{N}+)*|(?<![\p{L}\p{N}])[A-Za-z](?:\.\p{N}+)*(?![\p{L}\p{N}])/gu;
/** The numberings of a link's words, the longest first (spec 3.5: “取这段文字里的编号再找一次”). */
export function numberings(original: string): string[] {
  const whole = linkKey(original);
  const found = [...original.normalize("NFKC").matchAll(NUMBERING)]
    .map((m) => m[0])
    .filter((p) => p !== whole)
    .sort((a, b) => b.length - a.length);
  return [...new Set(found)];
}
/** What to look for: the link's words, then each of its numberings. */
export function needles(original: string): string[] {
  const whole = linkKey(original);
  return whole ? [whole, ...numberings(original)] : [];
}
/**
 * The words of the original page's text layer under a link: each letter
 * whose middle lies in the link's box, in the text layer's order.
 */
export function wordsUnder(view: PdfPageView, box: Box): string {
  const page = view.element.getBoundingClientRect();
  if (!page.width) return "";
  const x0 = page.left + (box[0] / 1000) * page.width - 1,
    y0 = page.top + (box[1] / 1000) * page.height - 1,
    x1 = page.left + (box[2] / 1000) * page.width + 1,
    y1 = page.top + (box[3] / 1000) * page.height + 1;
  let out = "";
  const range = document.createRange();
  for (const span of view.text.querySelectorAll<HTMLElement>("span")) {
    if (span.querySelector("span")) continue;
    const r = span.getBoundingClientRect();
    if (r.right < x0 || r.left > x1 || r.bottom < y0 || r.top > y1) continue;
    for (const node of span.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const text = node.textContent ?? "";
      // A gap between two spans keeps words apart.
      if (out && !/\s$/u.test(out)) out += " ";
      for (let i = 0; i < text.length; ) {
        const step = (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
        range.setStart(node, i);
        range.setEnd(node, i + step);
        const c = range.getBoundingClientRect();
        const cx = (c.left + c.right) / 2,
          cy = (c.top + c.bottom) / 2;
        if (c.width && cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1)
          out += text.slice(i, i + step);
        i += step;
      }
    }
  }
  return out.trim();
}
const ALNUM = /[A-Za-z0-9]/u;
/**
 * The `nth` place (from 0) of `needle` in a block's shown words, compared
 * as `linkKey` does: formulas (KaTeX) and a contents entry's dots are not
 * words. A numbering (`alone`) counts only where it stands alone: “C” in
 * “第 C 节”, not in “Crooks”; “4” in “表 4”, not in “1976”. Null when it is
 * not there so many times.
 */
export function findInBlock(
  el: HTMLElement,
  needle: string,
  nth: number,
  alone = false,
): Range | null {
  if (!needle) return null;
  const at: [Text, number, number][] = [];
  /** Whether blank stood before each letter. */
  const spaced: boolean[] = [];
  let text = "",
    blank = false;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(".katex, .ft-leader")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = (node as Text).data;
    for (let i = 0; i < data.length; ) {
      const step = (data.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
      const shown = linkKey(data.slice(i, i + step));
      if (!shown) blank = true;
      for (const ch of shown) {
        text += ch;
        at.push([node as Text, i, i + step]);
        spaced.push(blank);
        blank = false;
      }
      i += step;
    }
    // Another text node (a formula, a label between) parts words.
    blank = true;
  }
  const free = (from: number) => {
    const to = from + needle.length;
    return (
      (from === 0 || spaced[from] || !ALNUM.test(text[from - 1]!)) &&
      (to >= text.length || spaced[to] || !ALNUM.test(text[to]!))
    );
  };
  let from = -1;
  for (let k = 0; k <= nth; k++) {
    do from = text.indexOf(needle, from + 1);
    while (from >= 0 && alone && !free(from));
    if (from < 0) return null;
  }
  const start = at[from]!,
    end = at[from + needle.length - 1]!;
  const range = document.createRange();
  range.setStart(start[0], start[1]);
  range.setEnd(end[0], end[2]);
  return range;
}
/** Boxes on one line (a range's inline boxes) joined; returned top to bottom. */
export function joinLines(rects: readonly DOMRect[]): Box[] {
  const lines: [number, number, number, number][] = [];
  for (const r of rects) {
    if (r.width < 0.5 || r.height < 0.5) continue;
    const mid = (r.top + r.bottom) / 2;
    const same = lines.find((l) => mid > l[1] && mid < l[3]);
    if (same) {
      same[0] = Math.min(same[0], r.left);
      same[1] = Math.min(same[1], r.top);
      same[2] = Math.max(same[2], r.right);
      same[3] = Math.max(same[3], r.bottom);
    } else lines.push([r.left, r.top, r.right, r.bottom]);
  }
  return lines.sort((a, b) => a[1] - b[1]);
}
/**
 * An anchor laid as one or more parts (the lines its words run over), in
 * the layer's own units: `%` of the page, or points of the scaled layer.
 */
export function layAnchor(
  a: HTMLAnchorElement,
  parts: readonly Box[],
  unit: "%" | "px",
) {
  const x0 = Math.min(...parts.map((p) => p[0])),
    y0 = Math.min(...parts.map((p) => p[1])),
    x1 = Math.max(...parts.map((p) => p[2])),
    y1 = Math.max(...parts.map((p) => p[3]));
  const v = (n: number) => `${n.toFixed(3)}${unit}`;
  Object.assign(a.style, {
    left: v(x0),
    top: v(y0),
    width: v(x1 - x0),
    height: v(y1 - y0),
  });
  a.dataset.twin = "";
  for (const [p0, q0, p1, q1] of parts) {
    const part = document.createElement("span");
    part.className = "pdf-link-part";
    // Inside the anchor, in shares of it: the same at every zoom.
    Object.assign(part.style, {
      left: `${(((p0 - x0) / Math.max(1e-6, x1 - x0)) * 100).toFixed(3)}%`,
      top: `${(((q0 - y0) / Math.max(1e-6, y1 - y0)) * 100).toFixed(3)}%`,
      width: `${(((p1 - p0) / Math.max(1e-6, x1 - x0)) * 100).toFixed(3)}%`,
      height: `${(((q1 - q0) / Math.max(1e-6, y1 - y0)) * 100).toFixed(3)}%`,
    });
    a.append(part);
  }
}
/**
 * Lays a translated page's links. `kept`: the page keeps its original
 * (every link where it is). Otherwise each link over an item goes to its
 * words in the translation, the k-th link with the same words to their
 * k-th place, or to the whole item; links over kept print stay where they
 * are. Returns the two layers made: over the page (in %) and in the
 * scaled layer of the translation (in points).
 */
export function layTwinLinks(options: {
  view: PdfPageView;
  list: readonly PdfPageLink[];
  size: readonly [number, number];
  items: readonly LinkItem[];
  flow: HTMLElement | null;
  kept: boolean;
}): { page: HTMLElement; flow: HTMLElement | null; deferred: boolean } {
  const { view, list, size, items, flow } = options;
  const [w, h] = size;
  const pageLayer = document.createElement("div");
  pageLayer.className = "pdf-links";
  const flowLayer = flow ? document.createElement("div") : null;
  if (flowLayer) flowLayer.className = "pdf-links";
  const scaled = flow?.getBoundingClientRect();
  const s = scaled && scaled.width ? scaled.width / w : 1;
  /** Links on the translation that could not be measured: laid once it is laid out. */
  let deferred = false;
  const toFlow = (r: Box): Box => [
    (r[0] - scaled!.left) / s,
    (r[1] - scaled!.top) / s,
    (r[2] - scaled!.left) / s,
    (r[3] - scaled!.top) / s,
  ];
  const keep = (link: PdfPageLink) => {
    const a = view.links!.anchor(link);
    layAnchor(a, [[...link.box].map((v) => v / 10) as unknown as Box], "%");
    pageLayer.append(a);
  };
  // In reading order, so the k-th link with the same words takes their k-th place.
  const ordered = [...list].sort(
    (a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0],
  );
  /** Places taken, by item set (a leaf set in two places is two) and words. */
  const used = new Map<Element, Map<string, number>>();
  for (const link of ordered) {
    if (options.kept || !flowLayer || !scaled) {
      keep(link);
      continue;
    }
    const pt: Box = [
      (link.box[0] / 1000) * w,
      (link.box[1] / 1000) * h,
      (link.box[2] / 1000) * w,
      (link.box[3] / 1000) * h,
    ];
    const on = itemUnder(pt, items);
    if (!on) {
      keep(link);
      continue;
    }
    // The translation not laid out (a page out of view): its words cannot be measured.
    if (!scaled.width) {
      deferred = true;
      continue;
    }
    const whole = (): Box[] => {
      const r = on.el.getBoundingClientRect();
      return [toFlow([r.left, r.top, r.right, r.bottom])];
    };
    // The k-th link with the same words takes their k-th place.
    const find = (needle: string, alone: boolean): Box[] => {
      const mine = used.get(on.el) ?? new Map<string, number>(),
        nth = mine.get(needle) ?? 0;
      const range = findInBlock(on.el, needle, nth, alone);
      if (!range) return [];
      mine.set(needle, nth + 1);
      used.set(on.el, mine);
      return joinLines([...range.getClientRects()]).map(toFlow);
    };
    const words = wordsUnder(view, link.box);
    // Its words in the translation; else, a link of the item's own (it
    // starts where the item starts and meets most of its lines, as a
    // contents entry's title link does), the whole item; else a numbering
    // of its words; else, meeting most of the item's lines, the whole item.
    let parts = linkKey(words) ? find(linkKey(words), false) : [];
    if (!parts.length && coversItem(pt, on.item) && startsItem(pt, on.item))
      parts = whole();
    for (const n of parts.length ? [] : numberings(words)) {
      parts = find(n, true);
      if (parts.length) break;
    }
    if (!parts.length && coversItem(pt, on.item)) parts = whole();
    // Found nowhere: not laid on the translated page (spec 3.5).
    if (!parts.length) continue;
    const a = view.links!.anchor(link);
    layAnchor(a, parts, "px");
    flowLayer.append(a);
  }
  return { page: pageLayer, flow: flowLayer, deferred };
}
