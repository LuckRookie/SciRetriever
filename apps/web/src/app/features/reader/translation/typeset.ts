import type {
  TranslatedPageGroup,
  TranslatedPageItem,
  TranslatedPageLayoutPage,
} from "@sciretriever/contracts";
import { markdown } from "../../../../reading/markdown.js";
import { findInBlock, linkKey, numberings } from "./twin-links.js";

/**
 * The translated page's type (ADR 0083 §3, document spec 9.10 “浏览器排版”).
 * Everything here is in page points: the groups are laid out in a layer as
 * large as the page in points and scaled with the page, so a page drawn at
 * another zoom keeps the same lines and nothing is measured again.
 */
/** The page's coefficient: translated type is the original's size times this. */
export const COEFFICIENT = 0.94;
/**
 * The most a page's coefficient goes up to (spec 9.10 “本页系数取放得下的最大值”):
 * the page's coefficient is the largest, from COEFFICIENT up to this, at
 * which every group of the page has room (see `fitPage`).
 */
export const CEILING = 1.15;
/**
 * Coefficients are tried on fixed steps, the same on every page: few
 * sizes, since the browser measures each new size of a face afresh (slow
 * for CJK faces, about a quarter of a second for a paragraph). The page's
 * coefficient goes up from COEFFICIENT to CEILING in steps of RISE; a group
 * that does not fit goes down towards the floor in steps of STEP.
 */
const RISE = 0.035;
const STEP = 0.015;
/** A coefficient on the steps: COEFFICIENT and `j` steps down (j < 0). */
const gridK = (j: number) => Math.round((COEFFICIENT + j * STEP) * 1000) / 1000;
/** A page's coefficient: COEFFICIENT and `j` steps up. */
const riseK = (j: number) => Math.round((COEFFICIENT + j * RISE) * 1000) / 1000;
/** The steps from COEFFICIENT up to CEILING. */
const STEPS = Math.round((CEILING - COEFFICIENT) / RISE);
/** CEILING, on the steps. */
const TOP = riseK(STEPS);
/** The step the page set last chose: tried first on the next (its sizes are measured). */
let recent = -1;
/**
 * Points an item may stand lower than it did at COEFFICIENT before a larger
 * coefficient counts as pushing it away from its original's place.
 */
const PUSH_SLACK = 0.5;
/** The lowest a group's coefficient goes, as a share of COEFFICIENT. */
export const FLOOR = 0.8;
/** The steps below COEFFICIENT that stay above the floor. */
const BELOW = Math.floor((COEFFICIENT * (1 - FLOOR)) / STEP - 1e-9);
/** Leading, times the type: CJK needs more than the original's (about 1.16). */
export const LEADING = 1.4;
/** The leading a group that does not fit is brought down to, step by step, before its type. */
export const TIGHT_LEADING = 1.2;
/** The leading used only when the type at its floor still does not fit at TIGHT_LEADING. */
export const LAST_LEADING = 1.1;
/** Body lines within this share of the page's body size are set at that size. */
const BODY_SPREAD = 0.06;
/** Slack, in points, before a group counts as not fitting. */
const SLACK = 0.5;

/**
 * A translation's leading Markdown list marker (“- ”, “* ”) shown as the
 * print's bullet; one character for one, so the stored text's offsets
 * still fall on the words shown.
 */
export const listMark = (translation: string) =>
  translation.replace(/^(\s*)[-*](?=\s)/u, "$1•");

/** One item of a group as it is set: its geometry and its words. */
export interface SetItem {
  readonly item: TranslatedPageItem;
  readonly translation: string;
  /** The original's words as shown, for placing its colour runs; none: runs placed by the translation alone. */
  readonly original?: string | undefined;
  /** The translation unit the item belongs to: a paragraph split across columns or round a figure is one unit. */
  readonly unit?: string | null | undefined;
  /** The block's type (paragraph, caption, footnote …). */
  readonly type?: string | undefined;
}
/** How a group was set: its coefficient, its leading (times the type), and whether it still overflows. */
export interface GroupFit {
  readonly k: number;
  /** Each item's own coefficient, when they differ (spec 9.10: each item as large as it has room for); else `k` for all. */
  readonly ks?: readonly number[];
  readonly lead: number;
  readonly overflow: boolean;
}

/**
 * An item's type size before the coefficient: a body line set at the
 * page's body size (spec 9.10: one size for a page's body), any other
 * (a heading, a footnote) at its own.
 */
export function baseSize(
  item: TranslatedPageItem,
  page: Pick<TranslatedPageLayoutPage, "body_font_size">,
) {
  const body = page.body_font_size;
  return body > 0 && Math.abs(item.font_size - body) <= body * BODY_SPREAD
    ? body
    : item.font_size;
}
/** The vertical middle of a box. */
const middle = (b: readonly number[]) => (b[1]! + b[3]!) / 2;
/**
 * The extra space above each item, in points: how much further its first
 * line stands from the line before it than one line of that item's leading.
 */
export function gapsOf(items: readonly TranslatedPageItem[]): number[] {
  return items.map((item, i) => {
    const before = items[i - 1];
    const last = before?.lines[before.lines.length - 1],
      first = item.lines[0];
    if (!before || !last || !first) return 0;
    return Math.max(0, middle(first) - middle(last) - before.line_pitch);
  });
}
const esc = (s: string) =>
  s.replace(/[&<>"]/gu, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;",
  );
const inline = (s: string) =>
  markdown.parseInline(s, { async: false }) as string;
/** A list bullet the PDF prints (a `marker` of one such mark). */
const BULLET = /^[-*•■–▪●◦·]$/u;
/** A translation that opens with a list bullet. */
const OPENS_BULLET = /^\s*(?:[-*](?=\s)|[•■–▪●◦·])/u;
/**
 * A translation that opens with a label (spec 9.10 “列表符号与编号从 PDF
 * 取”): “1.”, “2.2.1”, “(a)”, “[3]”, “a)”, “IV.”.
 */
const OPENS_LABEL =
  /^\s*(?:\d+(?:\.\d+)*\.(?=\s|$|[^\d])|\d+(?:\.\d+)+|[(（][A-Za-z0-9]{1,4}[)）]|\[\d{1,4}(?:[,–-]\d{1,4})*\]|[A-Za-z][)）]|[IVXLCivxlc]+\.(?=\s|$))/u;
/**
 * The PDF's list mark or number (the layout's `marker`, translated-page-v5)
 * when the translation does not already open with one of its kind: a
 * bullet where the translation opens with no bullet, a number or label
 * where it opens with no label (a translation opening with “3.5 eV” still
 * takes the bullet before it). None when the item has no marker.
 */
export function markerToHang(
  item: Pick<TranslatedPageItem, "marker">,
  translation: string,
): string | null {
  const marker = item.marker?.trim();
  if (!marker) return null;
  const start = translation.trimStart();
  if (start.startsWith(marker)) return null;
  const opens = BULLET.test(marker) ? OPENS_BULLET : OPENS_LABEL;
  return opens.test(start) ? null : marker;
}
/**
 * A hung mark's look from the PDF (spec 9.10, translated-page-v6): its
 * colour where it differs from the item's (`marker_color`), and for a
 * single symbol the height of its ink (`marker_ink`, sized by `inkMarks`);
 * a number keeps the item's type.
 */
function markStyle(
  item: Pick<TranslatedPageItem, "marker_color" | "marker_ink">,
  mark: string,
): { ink: string; color: string } {
  return {
    ink:
      item.marker_ink && [...mark].length === 1
        ? ` data-ink="${item.marker_ink.height.toFixed(2)}"`
        : "",
    color: item.marker_color ? `;color:${item.marker_color}` : "",
  };
}
/** A hanging label: a short first word with no CJK letters (“•”, “(a)”, “C.1”, “4.”). */
const LABEL = /^(\s*[^\s\u3000-\u9fff\uff00-\uffef]{1,10}\s+)(?=\S)/u;
/**
 * The words of an item: its translation as inline Markdown (formulas by
 * KaTeX), a list marker as a bullet. Where the original's first line hangs
 * out from the rest (its first word a label, a bullet), that first word
 * keeps the hang so the text after it starts where the original's did.
 * The PDF's mark or number the translation lacks (`markerToHang`) is hung
 * there the same way, drawn by the hang's style and not part of the words
 * (the stored text's offsets still fall on the words shown). A trailing
 * number the translation repeats at its end is left to the trailing column.
 */
export function wordsOf(
  item: TranslatedPageItem,
  translation: string,
): { html: string; text: string } {
  let text = listMark(translation);
  if (item.trailing) {
    const n = item.trailing.text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    text = text.replace(new RegExp(`[\\s.·…]*${n}\\s*$`, "u"), "");
  }
  const hang = item.hang_x - item.first_x;
  const marker = markerToHang(item, translation);
  if (marker !== null) {
    const { ink, color } = markStyle(item, marker);
    return {
      html: `<span class="ft-hang" data-marker="${esc(marker)}"${ink} aria-hidden="true" style="min-width:${Math.max(0, hang).toFixed(2)}px${color}"></span>${inline(text.trimStart())}`,
      text,
    };
  }
  const label = hang >= 1 ? LABEL.exec(text) : null;
  // The translation's own label is the PDF's mark (the same number, or a
  // bullet for a bullet): drawn in the mark's colour and size.
  const own = label?.[1]!.trim() ?? "",
    printed = item.marker?.trim() ?? "";
  const { ink, color } =
    label &&
    printed &&
    (own === printed || (BULLET.test(own) && BULLET.test(printed)))
      ? markStyle(item, own)
      : { ink: "", color: "" };
  const html = label
    ? `<span class="ft-hang"${ink} style="min-width:${hang.toFixed(2)}px${color}">${inline(label[1]!)}</span>${inline(text.slice(label[1]!.length))}`
    : inline(text);
  return { html, text };
}
/** A glyph's ink above and below the baseline, per pixel of type, in a font (canvas metrics). */
const inks = new Map<string, { up: number; down: number }>();
let inkCanvas: CanvasRenderingContext2D | null = null;
const REF = 100;
function inkOf(font: string, glyph: string): { up: number; down: number } {
  const key = `${font}|${glyph}`;
  let got = inks.get(key);
  if (got) return got;
  inkCanvas ??= document.createElement("canvas").getContext("2d");
  if (!inkCanvas) return { up: 0.5, down: 0 };
  inkCanvas.font = font.replace("{}", `${REF}px`);
  const m = inkCanvas.measureText(glyph);
  got = {
    up: m.actualBoundingBoxAscent / REF,
    down: m.actualBoundingBoxDescent / REF,
  };
  if (got.up + got.down > 0) inks.set(key, got);
  return got;
}
/** A computed style's font as a canvas font, its size left as `{}`. */
const fontOf = (style: CSSStyleDeclaration) =>
  `${style.fontStyle} ${style.fontWeight} {} ${style.fontFamily}`;
/**
 * Sizes and places each single-symbol mark of a group (spec 9.10
 * translated-page-v6, `marker_ink`), hung from the layout's marker or the
 * translation's own bullet: its type set so that its ink, as this page
 * draws the glyph in the hang's face, is as tall as the original's (in
 * page points, the flow's pixels), within 0.5 to 2.5 times the item's
 * type; its ink centred on the middle of the item's letters, as a print
 * centres a bullet on the line; its left edge at the original's. The hang
 * has no line height of its own and is moved, not set: the line and the
 * words keep their places. Written with the sizes (`applyFit`), the group
 * in the document; each glyph and face measured once.
 */
function inkMarks(element: HTMLElement) {
  for (const hang of element.querySelectorAll<HTMLElement>(
    ".ft-hang[data-ink]",
  )) {
    const block = hang.closest<HTMLElement>(".ft-block");
    const glyph = hang.dataset.marker ?? hang.textContent?.trim() ?? "",
      height = Number(hang.dataset.ink),
      size = parseFloat(block?.style.fontSize ?? "");
    if (!block || !glyph || !(height > 0) || !(size > 0)) continue;
    const style = getComputedStyle(block);
    const face = `${style.fontStyle} ${style.fontWeight} {} ${getComputedStyle(hang).fontFamily}`;
    const mark = inkOf(face, glyph),
      body = inkOf(fontOf(style), "中");
    const per = mark.up + mark.down;
    if (!(per > 0)) continue;
    const type = Math.min(2.5 * size, Math.max(0.5 * size, height / per));
    // The mark's ink middle on the middle of the item's letters.
    const top =
      ((mark.up - mark.down) / 2) * type - ((body.up - body.down) / 2) * size;
    hang.style.setProperty("--mark-size", `${type.toFixed(3)}px`);
    hang.style.setProperty("--mark-top", `${top.toFixed(3)}px`);
  }
}
/** Chinese closing marks, which never begin a line. */
const CLOSING = /^[、。，．：；！？）」』】〕〉》”’％…]+/u;
/** A formula that is only a superscript (a citation “$^{[23]}$”, a charge). */
const BARE_SUPERSCRIPT = /^\s*(?:\{\s*\})?\s*\^/u;
/**
 * A browser may break a line between a formula and the closing mark after
 * it (“…$x$。” set as “…x” / “。…”), or before a citation set as a bare
 * superscript (“…。” / “[23] …”), which Chinese never does: such a formula
 * is held together with the closing marks after it and, when it is a bare
 * superscript, with the letter before it.
 */
function holdClosing(block: HTMLElement) {
  for (const formula of block.querySelectorAll<HTMLElement>(".katex")) {
    let whole: Element = formula;
    while (
      whole.parentElement &&
      whole.parentElement !== block &&
      whole.parentElement.childNodes.length === 1
    )
      whole = whole.parentElement;
    const tex = formula.querySelector("annotation")?.textContent ?? "";
    const before = whole.previousSibling,
      after = whole.nextSibling;
    const lead =
      BARE_SUPERSCRIPT.test(tex) &&
      before instanceof Text &&
      /\S$/u.test(before.data)
        ? before.splitText(before.data.length - 1)
        : null;
    const marks = after instanceof Text ? CLOSING.exec(after.data) : null;
    if (marks) (after as Text).splitText(marks[0].length);
    const tail = marks ? (after as Text) : null;
    if (!lead && !tail) continue;
    const held = document.createElement("span");
    held.className = "ft-held";
    whole.before(held);
    if (lead) held.append(lead);
    held.append(whole);
    if (tail) held.append(tail);
  }
}
/**
 * One group's element: a box at the group's place holding its items, each
 * a `.ft-block` at its original's place or under the one before (see
 * `applyFit`), in the Song or the Hei face as its original is serif or
 * not. Each item keeps its
 * original's first-line start (as an indent), its continuation start (as
 * its left padding), its right edge, alignment, weight, slant and colour;
 * a trailing number stands at its right, joined by dots where the
 * original's were. Sizes are written by `applyFit`.
 */
export function groupElement(
  group: TranslatedPageGroup,
  items: readonly SetItem[],
): { element: HTMLElement; blocks: HTMLElement[] } {
  const [x0, , x1] = group.box;
  const element = document.createElement("div");
  element.className = "ft-group";
  Object.assign(element.style, {
    left: `${x0}px`,
    width: `${Math.max(1, x1 - x0)}px`,
  });
  const placesToAvoid = avoidsOf(group);
  for (const avoid of placesToAvoid) element.append(avoid.spacer, avoid.el);
  if (placesToAvoid.length) avoids.set(element, placesToAvoid);
  const blocks = items.map(({ item, translation, original }) => {
    const el = document.createElement("div");
    el.className = "ft-block";
    el.dataset.leafId = item.leaf_id;
    el.dataset.align = item.align;
    // Spec 9.10: a serif original in the Song face, a sans-serif one in the
    // Hei face; a layout without the field (v1) counts as serif.
    el.dataset.face = item.serif === false ? "sans" : "serif";
    const right = item.trailing ? item.trailing.right : item.right_x;
    Object.assign(el.style, {
      paddingLeft: `${Math.max(0, item.hang_x - x0)}px`,
      paddingRight: `${Math.max(0, x1 - right)}px`,
      fontWeight: item.bold ? "700" : "400",
      // Chinese type has no italic: a slanted CJK face only looks broken.
      fontStyle: "normal",
      color: item.color,
    });
    const indent = `${(item.first_x - item.hang_x).toFixed(2)}px`;
    const { html } = wordsOf(item, translation);
    if (item.trailing) {
      el.dataset.trailing = "";
      const text = document.createElement("span"),
        leader = document.createElement("span"),
        number = document.createElement("span");
      text.className = "ft-text";
      text.style.textIndent = indent;
      text.innerHTML = html;
      leader.className = "ft-leader";
      if (item.trailing.leader) leader.dataset.dots = "";
      leader.setAttribute("aria-hidden", "true");
      number.className = "ft-trail";
      number.innerHTML = esc(item.trailing.text);
      el.append(text, leader, number);
    } else {
      el.style.textIndent = indent;
      el.innerHTML = html;
    }
    holdClosing(el);
    paintRuns(el, item.color_runs ?? [], original ?? "");
    element.append(el);
    return el;
  });
  return { element, blocks };
}
/** Points kept between the translation and a place it goes round. */
const AVOID_GAP = 2;
/** Less room than this beside a place, in points: the translation goes under it instead. */
const AVOID_ROOM = 24;
/** A place the translation goes round: a float as tall as it, on the side away from the text. */
interface Avoid {
  readonly el: HTMLElement;
  /** A float of no width before it, as tall as from the float above to its top. */
  readonly spacer: HTMLElement;
  readonly box: readonly [number, number, number, number];
  readonly side: "left" | "right";
}
const avoids = new WeakMap<HTMLElement, readonly Avoid[]>();
/**
 * A group's obstacles (spec 9.10 “避让区”: a table, a figure, their
 * captions, words left unplaced) as floats the translation flows round:
 * each on the side of the group it is nearer, as wide as from that edge
 * to its far side and a little more, so the lines beside it end short of
 * it; one leaving too little room beside it takes the whole width, and the
 * lines go on below it. Their heights are written by `applyFit`, which
 * knows where the group's top stands.
 */
function avoidsOf(group: TranslatedPageGroup): Avoid[] {
  const [gx0, , gx1] = group.box,
    width = gx1 - gx0;
  const out = [...(group.obstacles ?? [])]
    .filter((b) => b[2] > gx0 && b[0] < gx1 && b[3] > b[1])
    .sort((a, b) => a[1] - b[1] || a[0] - b[0])
    .map((box): Avoid => {
      const left = box[0] - gx0,
        right = gx1 - box[2];
      const side = left >= right ? "right" : "left";
      let wide =
        side === "right" ? gx1 - box[0] + AVOID_GAP : box[2] - gx0 + AVOID_GAP;
      if (Math.max(left, right) < AVOID_ROOM) wide = width;
      const el = document.createElement("span");
      el.className = "ft-avoid";
      el.dataset.side = side;
      el.setAttribute("aria-hidden", "true");
      Object.assign(el.style, {
        float: side,
        clear: side,
        width: `${Math.max(0, Math.min(width, wide)).toFixed(3)}px`,
      });
      // A float's margin keeps lines away as its box does: the space above
      // it is a float of no width, which lines pass.
      const spacer = document.createElement("span");
      spacer.className = "ft-avoid";
      spacer.setAttribute("aria-hidden", "true");
      Object.assign(spacer.style, { float: side, clear: side, width: "0px" });
      return { el, spacer, box, side };
    });
  return out;
}
/**
 * Writes the floats' heights for a group whose top stands at `top`: each
 * float's top as high as floats may go (not above an earlier float's top,
 * below an earlier one on its side); the spacer before it as tall as from
 * there to its obstacle's top, the float as tall as the obstacle.
 */
function placeAvoids(element: HTMLElement, top: number) {
  const list = avoids.get(element);
  if (!list) return;
  let highest = 0;
  const bottom = { left: 0, right: 0 };
  for (const { el, spacer, box, side } of list) {
    const from = box[1] - top,
      to = box[3] - top;
    const at = Math.max(highest, bottom[side]);
    const gap = Math.max(0, from - at),
      height = Math.max(0, to - at - gap);
    spacer.style.height = `${gap.toFixed(3)}px`;
    el.style.height = `${height.toFixed(3)}px`;
    highest = at + gap;
    bottom[side] = at + gap + height;
  }
}
/** A text's words in a colour of their own, as one span per text node they cover. */
function paint(range: Range, color: string) {
  const root = range.commonAncestorContainer;
  const nodes: Text[] = [];
  if (root instanceof Text) nodes.push(root);
  else {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode())
      if (range.intersectsNode(n) && !n.parentElement?.closest(".katex"))
        nodes.push(n as Text);
  }
  const parts = nodes.map((node) => ({
    node,
    from: node === range.startContainer ? range.startOffset : 0,
    to: node === range.endContainer ? range.endOffset : node.length,
  }));
  for (const { node, from, to } of parts) {
    if (to <= from) continue;
    if (to < node.length) node.splitText(to);
    const words = from > 0 ? node.splitText(from) : node;
    const span = document.createElement("span");
    span.className = "ft-color";
    span.style.color = color;
    words.before(span);
    span.append(words);
  }
}
/** What parts the numbers of a citation list (“1,2”, “3–9”). */
const CITE_LIST = /[,，–—-]/u;
/** Brackets a citation stands in: half and full width. */
const OPEN = /[([（【［]/u,
  CLOSE = /[)\]）】］]/u;
/** Whether a place in a text, given the text before it, stands inside brackets. */
const bracketed = (before: string) => {
  let depth = 0;
  for (const ch of before)
    if (OPEN.test(ch)) depth++;
    else if (CLOSE.test(ch) && depth > 0) depth--;
  return depth > 0;
};
const ALNUM = /[A-Za-z0-9]/u;
/** A text as `linkKey` compares it, with whether a blank stood before each letter. */
interface Keyed {
  readonly text: string;
  readonly spaced: readonly boolean[];
}
function keyed(original: string): Keyed {
  let text = "",
    blank = false;
  const spaced: boolean[] = [];
  for (const ch of original.normalize("NFKC")) {
    if (/\s/u.test(ch)) {
      blank = true;
      continue;
    }
    text += ch;
    spaced.push(blank);
    blank = false;
  }
  return { text, spaced };
}
/** Where `needle` stands in a text; `alone`: not inside a longer word or number (as `findInBlock` counts it). */
function placesIn(
  { text, spaced }: Keyed,
  needle: string,
  alone: boolean,
): number[] {
  const out: number[] = [];
  for (
    let at = text.indexOf(needle);
    at >= 0;
    at = text.indexOf(needle, at + 1)
  ) {
    const end = at + needle.length;
    if (
      alone &&
      !(
        (at === 0 || spaced[at] || !ALNUM.test(text[at - 1]!)) &&
        (end >= text.length || spaced[end] || !ALNUM.test(text[end]!))
      )
    )
      continue;
    out.push(at);
  }
  return out;
}
/** Every place of `needle` in a block's shown words (see `findInBlock`), in order. */
function rangesIn(block: HTMLElement, needle: string, alone: boolean): Range[] {
  const out: Range[] = [];
  for (let k = 0; ; k++) {
    const range = findInBlock(block, needle, k, alone);
    if (!range) return out;
    out.push(range);
  }
}
/** Whether a range of a block stands inside brackets. */
function rangeBracketed(block: HTMLElement, range: Range): boolean {
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(range.startContainer, range.startOffset);
  return bracketed(before.toString());
}
/**
 * The places in the translation of the original's places `chosen` (by
 * their order among all `source` places of the same words): the same
 * order when both texts have the words as often; else, when every chosen
 * place is a bracketed one (a citation), the same order among the
 * bracketed places, when both have as many; else none (spec 9.10 颜色片段:
 * 宁可不染，也不染错).
 */
function matchPlaces(
  sourceText: Keyed,
  source: readonly number[],
  chosen: readonly number[],
  block: HTMLElement,
  ranges: readonly Range[],
): Range[] {
  if (ranges.length === source.length) return chosen.map((i) => ranges[i]!);
  const inS = source.flatMap((p, i) =>
    bracketed(sourceText.text.slice(0, p)) ? [i] : [],
  );
  const inT = ranges.filter((r) => rangeBracketed(block, r));
  if (inS.length !== inT.length || !chosen.every((i) => inS.includes(i)))
    return [];
  return chosen.map((i) => inT[inS.indexOf(i)]!);
}
/**
 * An item's colour runs (spec 9.10 “颜色片段”: a citation, a link, a word
 * in an accent colour) in their colour where the translation has the same
 * words, found as a link's words are (`twin-links.ts`): the run's words,
 * else their numbering. The runs with the same words are placed by their
 * order among all the places of those words in the original item, not
 * among the runs alone: all of them when every place is a run; else the
 * bracketed places (citations) when the runs are as many as those; else
 * the run is not placed. Each is then coloured at its place in the
 * translation (`matchPlaces`); a run that cannot be placed for certain is
 * left uncoloured. A formula whose shown words are exactly a run's (a
 * citation set as a superscript, “$^{[12]}$”), or a list of runs (“1,2”),
 * takes the run's colour whole.
 */
export function paintRuns(
  block: HTMLElement,
  runs: readonly { readonly text: string; readonly color: string }[],
  /** The original item's words, as shown. */
  original: string,
) {
  const sourceText = keyed(original);
  const byWords = new Map<string, { text: string; colors: string[] }>();
  for (const run of runs) {
    const whole = linkKey(run.text);
    if (!whole) continue;
    const known = byWords.get(whole);
    if (known) known.colors.push(run.color);
    else byWords.set(whole, { text: run.text, colors: [run.color] });
  }
  const toPaint: [Range, string][] = [];
  for (const [whole, { text, colors }] of byWords) {
    const source = placesIn(sourceText, whole, false);
    // Which of the original's places are the runs.
    const chosen =
      colors.length === source.length
        ? source.map((_, i) => i)
        : (() => {
            const inBrackets = source.flatMap((p, i) =>
              bracketed(sourceText.text.slice(0, p)) ? [i] : [],
            );
            return inBrackets.length === colors.length ? inBrackets : null;
          })();
    const ranges = rangesIn(block, whole, false);
    if (ranges.length) {
      // The original's words not found as such: placed only when every
      // place in the translation is a run.
      const got = !source.length
        ? ranges.length === colors.length
          ? ranges
          : []
        : chosen
          ? matchPlaces(sourceText, source, chosen, block, ranges)
          : [];
      got.forEach((r, i) => toPaint.push([r, colors[i]!]));
      continue;
    }
    if (!chosen || !source.length) continue;
    // Not in the translation as such: its numbering (“图 4” for “Fig. 4”).
    for (const n of numberings(text)) {
      const found = rangesIn(block, n, true);
      if (!found.length) continue;
      const places = placesIn(sourceText, n, true);
      // Each chosen run's numbering, by its order among the numbering's places.
      const inner = chosen.map((i) =>
        places.findIndex(
          (p) => p >= source[i]! && p + n.length <= source[i]! + whole.length,
        ),
      );
      if (inner.every((i) => i >= 0))
        matchPlaces(sourceText, places, inner, block, found).forEach((r, i) =>
          toPaint.push([r, colors[i]!]),
        );
      break;
    }
  }
  for (const [range, color] of toPaint) paint(range, color);
  // A formula that is exactly a run's words, or a list of runs (a
  // citation “1,2” or “3–9” whose numbers the print coloured one by one):
  // the whole formula in the colour, nothing inside it split.
  for (const formula of block.querySelectorAll<HTMLElement>(".katex")) {
    const shown = linkKey(
      formula.querySelector(".katex-html")?.textContent ?? "",
    );
    if (!shown) continue;
    const parts = byWords.has(shown) ? [shown] : shown.split(CITE_LIST);
    if (parts.every((part) => byWords.has(part)))
      formula.style.color = byWords.get(parts[0]!)!.colors[0]!;
  }
}
/** A group as it is set: its element, its layout, its items and their sizes. */
export interface GroupSet {
  readonly element: HTMLElement;
  readonly group: TranslatedPageGroup;
  readonly items: readonly SetItem[];
  readonly sizes: readonly number[];
}
/** The items of a group's element, without its floats. */
const blocksOf = (element: HTMLElement) =>
  element.querySelectorAll<HTMLElement>(":scope > .ft-block");
/**
 * Writes a group's sizes for coefficient `k` (one for the group, or one
 * per item) and leading `lead` (times the type): each item's type is its
 * base size times its coefficient. Each item starts
 * where its original's first line stood (spec 9.10 “每项从原文首行的位置开始”),
 * its first line's middle on that line's middle: a shorter translation
 * leaves space below it, and the next item is still at its own place. An
 * item set longer than its original, reaching past the next one's start,
 * pushes that one down, its first line as far below the last line before
 * as the originals' were, shrunk as the leading and the type are (never
 * widened past the original's): the line boxes' leading may overlap, the
 * words do not, so a heading's taller line box does not push the paragraph
 * under it from its place. Returns where the
 * group's top stands and how far each item was pushed below its place, in
 * points. The group is laid out (in the ruler) while this runs: each
 * item's place is read from the one set before it.
 */
export function applyFit(
  { element, group, items, sizes }: GroupSet,
  k: number | readonly number[],
  lead: number,
): { top: number; pushed: number[] } {
  const blocks = blocksOf(element);
  const kOf = (i: number) => (typeof k === "number" ? k : k[i]!);
  const shrink = (i: number) =>
    Math.min(
      1,
      (Math.max(kOf(i - 1), kOf(i)) / COEFFICIENT) * (lead / LEADING),
    );
  const leadings = items.map(({ item }, i) => {
    const el = blocks[i],
      size = sizes[i]! * kOf(i),
      // An item of one original line (a contents entry, a heading) keeps
      // its original line's height, so a run of them does not drift down;
      // never tighter than 1.2 times the type, never looser than the group's.
      leading =
        item.lines.length === 1
          ? Math.min(
              size * lead,
              Math.max(size * TIGHT_LEADING, item.line_pitch),
            )
          : size * lead;
    if (el) {
      el.style.fontSize = `${size.toFixed(3)}px`;
      el.style.lineHeight = `${leading.toFixed(3)}px`;
      el.style.marginTop = "0px";
    }
    return leading;
  });
  inkMarks(element);
  const first = items[0]?.item.lines[0];
  const top = first ? middle(first) - leadings[0]! / 2 : group.box[1];
  element.style.top = `${top.toFixed(3)}px`;
  placeAvoids(element, top);
  const pushed = items.map(() => 0);
  if (items.length < 2) return { top, pushed };
  const origin = element.getBoundingClientRect().top;
  let below = 0,
    /** The middle of the last line set so far, as its words stand. */
    lastMiddle = 0;
  items.forEach(({ item }, i) => {
    const el = blocks[i];
    if (!el) return;
    if (i > 0) {
      const line = item.lines[0];
      const at = line ? middle(line) - leadings[i]! / 2 - top : -Infinity;
      // The closest it may come: its first line as far below the last line
      // before as the original's were apart (closer as the type and the
      // leading are made smaller), never closer than LAST_LEADING times the
      // larger type. Line boxes may overlap in their leading, words do not:
      // an item stays at its place unless the one before runs longer.
      const last = items[i - 1]!.item.lines.at(-1);
      const apart = line && last ? middle(line) - middle(last) : 0;
      const closest =
        lastMiddle +
        Math.max(
          apart * shrink(i),
          LAST_LEADING *
            Math.max(sizes[i - 1]! * kOf(i - 1), sizes[i]! * kOf(i)),
        ) -
        leadings[i]! / 2;
      const margin = Math.max(closest, at) - below;
      el.style.marginTop = `${margin.toFixed(3)}px`;
      if (line) pushed[i] = Math.max(0, below + margin - at);
    }
    below = el.getBoundingClientRect().bottom - origin;
    lastMiddle =
      lastLineMiddle(el, sizes[i]! * kOf(i), below - leadings[i]! / 2) - origin;
  });
  return { top, pushed };
}
/**
 * The middle of a block's last line of words, in client coordinates: its
 * lowest run of text no taller than a line (a formula's tall parts left
 * out); `fallback` (relative to the group) when it has none. A line box
 * can stand taller than its leading (a fallback face's ascent), so its
 * words, not its box, say where the line is.
 */
function lastLineMiddle(el: HTMLElement, size: number, fallback: number) {
  const range = document.createRange();
  range.selectNodeContents(el);
  let most = -Infinity;
  for (const r of range.getClientRects())
    if (r.width > 0.5 && r.height > 0.5 && r.height < size * 1.6)
      most = Math.max(most, (r.top + r.bottom) / 2);
  return Number.isFinite(most)
    ? most
    : fallback + el.parentElement!.getBoundingClientRect().top;
}
/**
 * How far, in points, each item's words stand past its right edge (a
 * formula too long to break): its visible words only, its formulas' parts
 * that cannot break and its letters. (Not its scroll width: a formula's
 * hidden MathML, one pixel wide where the formula starts, counts there and
 * stands out at a line's end.)
 */
function wider(element: HTMLElement): number[] {
  return [...blocksOf(element)].map((block) => {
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
  });
}
/** How tall a group's words are set, from its top to its last item's bottom (its floats left out). */
function heightOf(element: HTMLElement): number {
  const blocks = blocksOf(element),
    last = blocks[blocks.length - 1];
  if (!last) return 0;
  return (
    last.getBoundingClientRect().bottom - element.getBoundingClientRect().top
  );
}
/**
 * Where groups are measured: off screen, laid out alone, so a step of the
 * search lays out one small box rather than the page with its text layer.
 */
let ruler: HTMLElement | null = null;
const rulerHost = () => {
  if (!ruler?.isConnected) {
    ruler = document.createElement("div");
    ruler.className = "ft-ruler";
    ruler.setAttribute("aria-hidden", "true");
    document.body.append(ruler);
  }
  return ruler;
};
/** Runs `work` on a group laid out alone in the ruler, then puts it back where it was. */
function inRuler<T>(element: HTMLElement, work: () => T): T {
  const parent = element.parentNode,
    next = element.nextSibling;
  rulerHost().append(element);
  try {
    return work();
  } finally {
    if (parent) parent.insertBefore(element, next);
    else element.remove();
  }
}
/**
 * Loads the faces most formulas are set in (KaTeX's main, math italic and AMS
 * symbol faces) ahead of a translated page, so its first page does not wait on
 * them (`facesFor`). The CJK slices of the common letters are loaded with
 * the interface's (`warmInterfaceFonts`); the rest depend on the page's
 * words and are loaded with them.
 */
export function warmMathFaces() {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts) return;
  for (const font of [
    "16px KaTeX_Main",
    "italic 16px KaTeX_Math",
    "16px KaTeX_AMS",
  ])
    void fonts.load(font, "x").catch(() => undefined);
}
/** The longest a page waits for its faces before it is set with what has come. */
const FACES_WAIT_MS = 4000;
/** A web face and the letters it covers (its unicode-range, parsed). */
interface Face {
  readonly face: FontFace;
  readonly ranges: readonly (readonly [number, number])[];
}
/** The document's web faces by family, read again when faces are added. */
let faceBook: { size: number; byFamily: Map<string, Face[]> } | null = null;
const familyKey = (name: string) =>
  name
    .trim()
    .replace(/^["']|["']$/gu, "")
    .toLowerCase();
/** A unicode-range descriptor as ranges of code points. */
function rangesOf(descriptor: string): [number, number][] {
  return descriptor.split(",").flatMap((part): [number, number][] => {
    const m = /u\+([0-9a-f?]+)(?:-([0-9a-f]+))?/iu.exec(part.trim());
    if (!m) return [];
    const [, from, to] = m as unknown as [string, string, string | undefined];
    if (from.includes("?"))
      return [
        [
          parseInt(from.replace(/\?/gu, "0"), 16),
          parseInt(from.replace(/\?/gu, "f"), 16),
        ],
      ];
    const a = parseInt(from, 16);
    return [[a, to ? parseInt(to, 16) : a]];
  });
}
function webFaces(fonts: FontFaceSet): Map<string, Face[]> {
  if (faceBook?.size === fonts.size) return faceBook.byFamily;
  const byFamily = new Map<string, Face[]>();
  fonts.forEach((face) => {
    const key = familyKey(face.family);
    const list = byFamily.get(key) ?? [];
    list.push({ face, ranges: rangesOf(face.unicodeRange) });
    byFamily.set(key, list);
  });
  faceBook = { size: fonts.size, byFamily };
  return byFamily;
}
/** A face's weights: its descriptor's range, or its one weight. */
function weightsOf(face: FontFace): [number, number] {
  const named = (w: string) =>
    w === "bold" ? 700 : w === "normal" ? 400 : Number(w);
  const [a = 400, b = a] = face.weight.trim().split(/\s+/u).map(named);
  return [a, b];
}
/**
 * The web faces the browser takes `letters` from when they are set in a
 * face of `family` (a computed font-family list), `style` and `weight`:
 * for each letter, the first family in the list with a web face covering
 * it, of the style and weight (else of any); a family that is not a web
 * face (one installed, or generic) ends the search, as the browser may
 * take the letter from it.
 */
function facesOfLetters(
  fonts: FontFaceSet,
  family: string,
  style: string,
  weight: number,
  letters: Iterable<string>,
): Set<FontFace> {
  const book = webFaces(fonts);
  const families = family
    .split(",")
    .map(familyKey)
    .map((name) => {
      const all = book.get(name);
      if (!all) return null;
      const styled = all.filter((f) => f.face.style === style);
      const pool = styled.length ? styled : all;
      const weighted = pool.filter((f) => {
        const [a, b] = weightsOf(f.face);
        return weight >= a && weight <= b;
      });
      return weighted.length ? weighted : pool;
    });
  const out = new Set<FontFace>();
  for (const letter of letters) {
    const cp = letter.codePointAt(0)!;
    for (const faces of families) {
      if (!faces) break;
      const hit = faces.filter(({ ranges }) =>
        ranges.some(([a, b]) => cp >= a && cp <= b),
      );
      if (!hit.length) continue;
      for (const { face } of hit) out.add(face);
      break;
    }
  }
  return out;
}
/**
 * Has the faces a page's groups are set in loaded before they are measured
 * (spec 9.10): for each run of words, the web faces its letters are taken
 * from as it is styled (the CJK face's unicode-range slices for those
 * letters, a formula's KaTeX faces, a label's Latin face) are loaded, and
 * the page waits for them. Nothing is laid out for it: a layout while a
 * face is on its way shapes with the fallback, which is slow and gives the
 * fallback's widths. Measured with the faces themselves, a page is set
 * once. Resolves false when they did not all come within FACES_WAIT_MS
 * (the page is then set with what has come, and again once they are in).
 */
export async function facesFor(sets: readonly GroupSet[]): Promise<boolean> {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts || !sets.length) return true;
  const host = rulerHost();
  const places = sets.map(({ element }) => ({
    element,
    parent: element.parentNode,
    next: element.nextSibling,
  }));
  /** The letters of each face as styled: style, weight and family list. */
  const letters = new Map<string, Set<string>>();
  for (const { element } of places) host.append(element);
  try {
    const styled = new Map<Element, Set<string>>();
    for (const { element } of places) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = (node as Text).data,
          parent = node.parentElement;
        if (!parent || !text.trim()) continue;
        let mine = styled.get(parent);
        if (!mine) {
          const style = getComputedStyle(parent);
          const key = `${style.fontStyle}|${style.fontWeight}|${style.fontFamily}`;
          mine = letters.get(key) ?? new Set();
          letters.set(key, mine);
          styled.set(parent, mine);
        }
        for (const letter of text) if (letter.trim()) mine.add(letter);
      }
    }
  } finally {
    // Put back from the last, so each one's next sibling is in place again.
    for (const { element, parent, next } of places.reverse())
      if (parent) parent.insertBefore(element, next);
      else element.remove();
  }
  const needed = new Set<FontFace>();
  for (const [key, set] of letters) {
    const [style = "normal", weight = "400", family = ""] = key.split("|");
    for (const face of facesOfLetters(
      fonts,
      family,
      style,
      Number(weight),
      set,
    ))
      if (face.status !== "loaded") needed.add(face);
  }
  if (!needed.size) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const all = await Promise.race([
    Promise.all([...needed].map((face) => face.load())).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((done) => {
      timer = setTimeout(() => done(false), FACES_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  return all;
}
/**
 * The leadings tried, from the initial one down to the tight one, before
 * the type is made smaller (spec 9.10: “先把行距逐步降到 1.2 倍字号”).
 */
const LEADINGS = [LEADING, 1.35, 1.3, 1.25, TIGHT_LEADING];
/**
 * Sets a group at the page's coefficient `base` (spec 9.10): with 1.4
 * times the type for leading if it fits down to the group's bottom; else
 * with the leading brought down step by step to 1.2; else with the whole
 * group's coefficient lowered together, down to FLOOR of COEFFICIENT. What
 * still does not fit is set at the floor and marked as overflowing. Runs
 * in the ruler; returns the fit and how far each item was pushed down.
 */
function* settle(
  set: GroupSet,
  base: number,
  measure: Measure,
): Generator<void, { fit: GroupFit; pushed: readonly number[] }, void> {
  // Each measurement on its own, the caller free to yield in between.
  const fits = (k: number, lead: number) => measure(set, k, lead).fits;
  let result: GroupFit | null = null;
  for (const lead of LEADINGS) {
    const ok = fits(base, lead);
    yield;
    if (ok) {
      result = { k: base, lead, overflow: false };
      break;
    }
  }
  if (!result) {
    const floor = COEFFICIENT * FLOOR;
    // A slot between two formulas is often only as tall as the original
    // lines (about 1.1 times their type): the last resort is that leading.
    let lead: number | null = null;
    if (fits(floor, TIGHT_LEADING)) lead = TIGHT_LEADING;
    else {
      yield;
      if (fits(floor, LAST_LEADING)) lead = LAST_LEADING;
    }
    yield;
    if (lead === null)
      result = { k: floor, lead: LAST_LEADING, overflow: true };
    else {
      // On the same steps as the page's coefficient, so the sizes tried
      // repeat from group to group and page to page (each new size is
      // measured afresh by the browser).
      // Step −BELOW − 1 is the floor itself, which fits; step 0 does not.
      const at = (j: number) => (j < -BELOW ? floor : gridK(j));
      let low = -BELOW - 1,
        high = 0;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (fits(at(mid), lead)) low = mid;
        else high = mid;
        yield;
      }
      result = { k: at(low), lead, overflow: false };
    }
  }
  const fit = result;
  return { fit, pushed: measure(set, fit.k, fit.lead).pushed };
}
/** A group measured at a size and a leading (see `measurer`). */
interface Measured {
  /** Where the group's top stands. */
  readonly top: number;
  /** Whether its words fit down to its bottom. */
  readonly fits: boolean;
  /** How tall its words are set. */
  readonly used: number;
  /** How far each item was pushed below its place. */
  readonly pushed: readonly number[];
  /** How far each item's words stand past its right edge. */
  readonly wide: readonly number[];
}
type Measure = (
  set: GroupSet,
  k: number | readonly number[],
  lead: number,
) => Measured;
/**
 * Measures groups in the ruler, each size and leading of a group once: a
 * step of the search that asks again for a size already measured reads
 * what was measured (the same group laid out the same way measures the
 * same). The breaks `looseLines` put in are taken out of each group before
 * its first measurement.
 */
function measurer(): Measure {
  const known = new Map<GroupSet, Map<string, Measured>>();
  return (set, k, lead) => {
    let mine = known.get(set);
    if (!mine) {
      inRuler(set.element, () => unbreak(set.element));
      known.set(set, (mine = new Map()));
    }
    const key = `${set.items.map((_, i) => (typeof k === "number" ? k : k[i]!)).join(",")}|${lead}`;
    const was = mine.get(key);
    if (was) return was;
    const got = inRuler(set.element, (): Measured => {
      const { top, pushed } = applyFit(set, k, lead);
      const used = heightOf(set.element);
      return {
        top,
        fits: used <= set.group.box[3] - top + SLACK,
        used,
        pushed,
        wide: wider(set.element),
      };
    });
    mine.set(key, got);
    return got;
  };
}
/**
 * Sets a page's groups (spec 9.10 “系数取放得下的最大值”), a step at a
 * time: it yields after each measurement, so the caller can let the
 * browser draw and scroll in between (a new size of a CJK face takes a
 * while to measure); what it sets is the same however it is driven.
 *
 * Each group is first set at COEFFICIENT; a group that does not fit there
 * is set smaller on its own (`settle`). In every other group each item
 * then finds its own largest coefficient, in steps of RISE from
 * COEFFICIENT up to CEILING, at which the group has room in three senses:
 * - its words fit down to its bottom at the leading it had at COEFFICIENT
 *   (a larger type never costs a tighter leading);
 * - no item stands lower than it did at COEFFICIENT (by more than
 *   PUSH_SLACK): a larger type that sets an item on more lines and pushes
 *   the next one away from its original's place is no room;
 * - nothing that cannot break (a formula) stands further past its item's
 *   right edge than at COEFFICIENT.
 * A group is first measured at CEILING (most have room there): one that
 * fits at it with the initial leading, pushes no item and stands past no
 * right edge has room at every step below it as well, and needs no other
 * size measured (each new size of a CJK face costs the browser a while).
 * Every size and leading of a group is measured once (`measurer`).
 * The group is first tried as a whole (most groups have room at one
 * step for all their items); from the step all have room at, each item
 * in turn, top down, is tried larger with the ones before it at theirs:
 * an item that would push the next one from its place stays smaller, and
 * does not hold back the items that have room below them.
 * The page's coefficient: the items ordered by their own largest, the
 * largest first, the one at which their translated letters reach two
 * thirds of the page's running text (`pageStep`; paragraphs and lists,
 * not captions, headings or footnotes). Each item takes the smaller of its
 * own and the page's: most of a page's text is one size and as large as
 * it can be, and a tight item (a paragraph between formulas, one whose
 * translation runs as long as its original) is smaller on its own without
 * holding the page back. The parts of one paragraph on the page (carried
 * to the next column, or on below a figure) take the smallest of theirs
 * (`sameUnitSteps`). Measured in the ruler; loose justified lines are
 * then left-aligned (`looseLines`).
 */
export function* fitPageSteps(
  sets: readonly GroupSet[],
): Generator<void, GroupFit[], void> {
  const measure = measurer();
  const steps = STEPS;
  /** Each item's own largest step; −1 in a group set below COEFFICIENT. */
  const own = sets.map((set) => set.items.map(() => -1));
  /** The groups with room at CEILING as they are. */
  const roomy = new Set<number>();
  const first: { fit: GroupFit; pushed: readonly number[] }[] = [];
  for (const [i, set] of sets.entries()) {
    const ceiling = measure(set, TOP, LEADING);
    yield;
    if (
      ceiling.fits &&
      ceiling.pushed.every((p) => p <= PUSH_SLACK) &&
      ceiling.wide.every((w) => w <= SLACK)
    ) {
      first.push({
        fit: { k: COEFFICIENT, lead: LEADING, overflow: false },
        pushed: ceiling.pushed,
      });
      own[i] = set.items.map(() => steps);
      roomy.add(i);
      continue;
    }
    first.push(yield* settle(set, COEFFICIENT, measure));
    yield;
  }
  for (const [i, set] of sets.entries()) {
    const { fit, pushed } = first[i]!;
    if (fit.overflow || fit.k < COEFFICIENT || roomy.has(i)) continue;
    const at = measure(set, COEFFICIENT, fit.lead);
    const start = {
      wide: at.wide,
      used: at.used,
      free: set.group.box[3] - at.top + SLACK,
    };
    const room = (each: readonly number[]) => {
      const got = measure(
        set,
        each.map((step) => riseK(step)),
        fit.lead,
      );
      return (
        got.fits &&
        got.pushed.every((p, j) => p <= pushed[j]! + PUSH_SLACK) &&
        got.wide.every((w, j) => w <= start.wide[j]! + SLACK)
      );
    };
    const all = (step: number) => set.items.map(() => step);
    // Running text takes about k² of the room it is set in (its lines
    // longer and taller): the first step tried is the one the page before
    // chose (its sizes already measured), else where that says the room
    // ends, so a page tries few sizes.
    const guess =
      recent > 0
        ? recent
        : Math.floor(
            (COEFFICIENT * Math.sqrt(start.free / Math.max(1, start.used)) -
              COEFFICIENT) /
              RISE,
          );
    // Step `low` has room, step `high` has not (past the last: none).
    let low = 0,
      high = steps + 1;
    const probe = (step: number) => {
      if (room(all(step))) low = step;
      else high = step;
    };
    if (guess > 0 && guess < steps) {
      probe(guess);
      yield;
    }
    if (high > steps && low < steps) {
      probe(steps);
      yield;
    }
    while (high - low > 1) {
      probe((low + high) >> 1);
      yield;
    }
    const each = all(low);
    if (low < steps && set.items.length > 1)
      for (const j of each.keys()) {
        let up = low,
          over = steps + 1;
        while (over - up > 1) {
          // The ceiling first: an item with room to spare is set in one.
          const step = over > steps ? steps : (up + over) >> 1;
          each[j] = step;
          if (room(each)) up = step;
          else over = step;
          yield;
        }
        each[j] = up;
      }
    own[i] = each;
  }
  const page = pageStep(
    own.flat(),
    sets.flatMap((set) =>
      set.items.map((i) => (RUNNING.has(i.type ?? "") ? lettersOf(i) : 0)),
    ),
    sets.flatMap((set) => set.items.map(lettersOf)),
  );
  recent = page;
  const step = sameUnitSteps(
    sets.flatMap((set) => set.items),
    own.flat().map((o) => (o < 0 ? -1 : Math.min(o, page))),
  );
  const fits: GroupFit[] = [];
  let at = 0;
  for (const [i, set] of sets.entries()) {
    const { fit } = first[i]!;
    const mine = step.slice(at, (at += set.items.length));
    const got: GroupFit = mine.some((s) => s < 0)
      ? fit
      : {
          ...fit,
          k: riseK(Math.max(...mine)),
          ks: mine.map((s) => riseK(s)),
        };
    refitGroup(set, got);
    fits.push(got);
    yield;
  }
  return fits;
}
/** An item's translated letters, its blanks left out. */
const lettersOf = (item: SetItem) =>
  item.translation.replace(/\s+/gu, "").length;
/**
 * The block types of a page's running text, whose letters set the page's
 * coefficient: captions, headings and footnotes are short or set apart,
 * and size with it, not for it.
 */
const RUNNING = new Set(["text", "list"]);
/**
 * One paragraph in one size (spec 9.10): the parts of one paragraph on
 * the page (carried to the next column, on below a figure, or a leaf set
 * in two places) take the smallest of their steps. The layout says which
 * item continues which (`continues`: the leaf of the part before); a
 * layout that says it of none (before translated-page-v4) leaves it to
 * the translation units. Items set below COEFFICIENT (step −1) keep theirs.
 */
export function sameUnitSteps(
  items: readonly {
    readonly item: {
      readonly leaf_id: string;
      readonly continues?: string | null;
    };
    readonly unit?: string | null | undefined;
  }[],
  steps: readonly number[],
): number[] {
  const root = items.map((_, i) => i);
  const find = (i: number): number =>
    root[i] === i ? i : (root[i] = find(root[i]!));
  const join = (i: number, j: number) => {
    root[find(i)] = find(j);
  };
  const byLeaf = new Map<string, number[]>();
  items.forEach(({ item }, i) =>
    byLeaf.set(item.leaf_id, [...(byLeaf.get(item.leaf_id) ?? []), i]),
  );
  if (items.some(({ item }) => item.continues))
    items.forEach(({ item }, i) => {
      for (const j of item.continues ? (byLeaf.get(item.continues) ?? []) : [])
        if (j !== i) join(i, j);
    });
  else {
    const byUnit = new Map<string, number>();
    items.forEach(({ unit }, i) => {
      if (!unit) return;
      const j = byUnit.get(unit);
      if (j === undefined) byUnit.set(unit, i);
      else join(i, j);
    });
  }
  const least = new Map<number, number>();
  steps.forEach((step, i) => {
    if (step < 0) return;
    const r = find(i);
    least.set(r, Math.min(least.get(r) ?? Infinity, step));
  });
  return steps.map((step, i) => (step < 0 ? step : least.get(find(i))!));
}
/** Of the page's running text's letters, the share its coefficient is set for. */
const PAGE_SHARE = 2 / 3;
/**
 * The page's step (spec 9.10 “本页系数”): the items ordered by their own
 * largest step, the largest first; the step of the item at which their
 * letters reach PAGE_SHARE of the page's. `letters` counts the running
 * text only; a page with none counts `all` instead. Items set below
 * COEFFICIENT (step −1) count last; the page's step is never below 0.
 */
export function pageStep(
  own: readonly number[],
  letters: readonly number[],
  all: readonly number[] = letters,
) {
  const counted = letters.some((n) => n > 0) ? letters : all;
  const total = counted.reduce((a, b) => a + b, 0);
  if (!total) return Math.max(0, ...own);
  const order = own
    .map((step, i) => ({ step, letters: counted[i]! }))
    .sort((a, b) => b.step - a.step);
  let sum = 0;
  for (const { step, letters } of order) {
    sum += letters;
    if (sum >= total * PAGE_SHARE) return Math.max(0, step);
  }
  return 0;
}
/** Sets a page's groups in one go (`fitPageSteps` driven to its end). */
export function fitPage(sets: readonly GroupSet[]): GroupFit[] {
  const steps = fitPageSteps(sets);
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}
/** Writes a fit found before, its loose lines left-aligned again. */
export function refitGroup(set: GroupSet, fit: GroupFit) {
  inRuler(set.element, () => {
    unbreak(set.element);
    applyFit(set, fit.ks ?? fit.k, fit.lead);
    looseLines(set.element);
  });
}
/**
 * A justified line is left flush when stretching it would open its gaps by
 * more than this many ems each (the Owner, 2026-12-09: a line with only a
 * place or two to stretch at, its formula carried to the next line, is not
 * stretched). Ordinary lines open their gaps by a few hundredths of an em.
 */
const LOOSE_GAP_EM = 0.25;
const CJK = /[\u3000-\u9fff\uff00-\uffef]/u;
/** Takes out the breaks `looseLines` put in, joining the words again. */
function unbreak(element: HTMLElement) {
  const breaks = element.querySelectorAll(".ft-br");
  if (!breaks.length) return;
  for (const br of breaks) br.remove();
  element.normalize();
}
/** A piece of a line: a letter, a blank, or a formula or label kept whole. */
interface Atom {
  readonly node: Node;
  /** The letter's offset in its text node; −1 for an element. */
  readonly at: number;
  readonly box: DOMRect | null;
  /** Where justifying may open a gap: a blank or a CJK letter. */
  readonly gap: boolean;
}
/** The pieces of a block in order: letters, blanks, and formulas and labels kept whole. */
function atomsOf(block: HTMLElement): Atom[] {
  const out: Atom[] = [];
  const range = document.createRange();
  const walk = (node: Node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) {
        const data = (child as Text).data;
        for (let i = 0; i < data.length; i++) {
          const ch = data[i]!;
          if (/\s/u.test(ch)) {
            out.push({ node: child, at: i, box: null, gap: true });
            continue;
          }
          range.setStart(child, i);
          range.setEnd(child, i + 1);
          out.push({
            node: child,
            at: i,
            box: range.getBoundingClientRect(),
            gap: CJK.test(ch),
          });
        }
      } else if (child instanceof HTMLElement) {
        if (child.matches(".katex, .ft-hang"))
          out.push({
            node: child,
            at: -1,
            box: child.getBoundingClientRect(),
            gap: false,
          });
        else walk(child);
      }
    }
  };
  walk(block);
  return out;
}
/**
 * Each justified line (but the last) that, set flush left, would open its
 * gaps by more than LOOSE_GAP_EM each to reach the right edge ends with a
 * forced break, so it is set flush left and not stretched; the lines are
 * the same as before. Lines are read from the pieces' order: a piece
 * starting left of the one before begins a new line.
 */
function looseLines(element: HTMLElement) {
  for (const block of element.querySelectorAll<HTMLElement>(
    ':scope > .ft-block[data-align="justify"]:not([data-trailing])',
  )) {
    block.dataset.measure = "";
    try {
      const style = getComputedStyle(block),
        em = parseFloat(style.fontSize),
        right =
          block.getBoundingClientRect().right - parseFloat(style.paddingRight);
      const lines: {
        first: Atom;
        right: number;
        gaps: number;
        top: number;
        bottom: number;
      }[] = [];
      let last: DOMRect | null = null;
      for (const atom of atomsOf(block)) {
        const line = lines[lines.length - 1];
        if (!atom.box || !atom.box.width) {
          if (line && atom.gap) line.gaps++;
          continue;
        }
        if (!line || (last && atom.box.left < last.left - 0.5 * em)) {
          lines.push({
            first: atom,
            right: atom.box.right,
            gaps: 0,
            top: atom.box.top,
            bottom: atom.box.bottom,
          });
        } else line.right = Math.max(line.right, atom.box.right);
        if (atom.gap) lines[lines.length - 1]!.gaps++;
        last = atom.box;
      }
      // A line beside a place the group goes round ends at the place.
      const floats = [
        ...element.querySelectorAll<HTMLElement>(
          ':scope > .ft-avoid[data-side="right"]',
        ),
      ].map((f) => f.getBoundingClientRect());
      const edge = (line: { top: number; bottom: number }) =>
        Math.min(
          right,
          ...floats
            .filter(
              (f) =>
                f.height > 0 &&
                f.top < (line.top + line.bottom) / 2 &&
                f.bottom > (line.top + line.bottom) / 2,
            )
            .map((f) => f.left),
        );
      // The line's gaps to open, and where the next line starts.
      const ends = lines.slice(0, -1).flatMap((line, i) => {
        const slack = edge(line) - line.right;
        return slack / Math.max(1, line.gaps) > LOOSE_GAP_EM * em
          ? [lines[i + 1]!.first]
          : [];
      });
      // From the end, so earlier places stay where they are.
      for (const { node, at } of ends.reverse()) {
        const br = document.createElement("br");
        br.className = "ft-br";
        if (at < 0) node.parentNode!.insertBefore(br, node);
        else {
          const rest = (node as Text).splitText(at);
          rest.parentNode!.insertBefore(br, rest);
        }
      }
    } finally {
      delete block.dataset.measure;
    }
  }
}
