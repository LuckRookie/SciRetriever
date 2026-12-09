import type {
  TranslatedPageGroup,
  TranslatedPageItem,
  TranslatedPageLayoutPage,
} from "@sciretriever/contracts";
import { markdown } from "../../../../reading/markdown.js";

/**
 * The translated page's type (ADR 0083 §3, document spec 9.10 “浏览器排版”).
 * Everything here is in page points: the groups are laid out in a layer as
 * large as the page in points and scaled with the page, so a page drawn at
 * another zoom keeps the same lines and nothing is measured again.
 */
/** The page's coefficient: translated type is the original's size times this. */
export const COEFFICIENT = 0.94;
/** The lowest a group's coefficient goes, as a share of COEFFICIENT. */
export const FLOOR = 0.8;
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
}
/** How a group was set: its coefficient, its leading (times the type), and whether it still overflows. */
export interface GroupFit {
  readonly k: number;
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
/** A hanging label: a short first word with no CJK letters (“•”, “(a)”, “C.1”, “4.”). */
const LABEL = /^(\s*[^\s\u3000-\u9fff\uff00-\uffef]{1,10}\s+)(?=\S)/u;
/**
 * The words of an item: its translation as inline Markdown (formulas by
 * KaTeX), a list marker as a bullet. Where the original's first line hangs
 * out from the rest (its first word a label, a bullet), that first word
 * keeps the hang so the text after it starts where the original's did. A
 * trailing number the translation repeats at its end is left to the
 * trailing column.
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
  const label = hang >= 1 ? LABEL.exec(text) : null;
  const html = label
    ? `<span class="ft-hang" style="min-width:${hang.toFixed(2)}px">${inline(label[1]!)}</span>${inline(text.slice(label[1]!.length))}`
    : inline(text);
  return { html, text };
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
  const blocks = items.map(({ item, translation }) => {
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
    element.append(el);
    return el;
  });
  return { element, blocks };
}
/**
 * Writes a group's sizes for coefficient `k` and leading `lead` (times the
 * type): each item's type is its base size times `k`. Each item starts
 * where its original's first line stood (spec 9.10 “每项从原文首行的位置开始”),
 * its first line's middle on that line's middle: a shorter translation
 * leaves space below it, and the next item is still at its own place. An
 * item set longer than its original, reaching past the next one's start,
 * pushes that one down, the space between them shrunk as the leading and
 * the type are. Returns where the group's top stands. The group is laid
 * out (in the ruler) while this runs: each item's place is read from the
 * one set before it.
 */
export function applyFit(
  element: HTMLElement,
  group: TranslatedPageGroup,
  items: readonly SetItem[],
  sizes: readonly number[],
  gaps: readonly number[],
  k: number,
  lead: number,
): number {
  const blocks = element.children;
  const shrink = (k / COEFFICIENT) * (lead / LEADING);
  const leadings = items.map(({ item }, i) => {
    const el = blocks[i] as HTMLElement | undefined,
      size = sizes[i]! * k,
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
  const first = items[0]?.item.lines[0];
  const top = first ? middle(first) - leadings[0]! / 2 : group.box[1];
  element.style.top = `${top.toFixed(3)}px`;
  if (items.length < 2) return top;
  const origin = element.getBoundingClientRect().top;
  let below = 0;
  items.forEach(({ item }, i) => {
    const el = blocks[i] as HTMLElement | undefined;
    if (!el) return;
    if (i > 0) {
      const line = item.lines[0];
      const at = line ? middle(line) - leadings[i]! / 2 - top : -Infinity;
      const margin = Math.max(gaps[i]! * shrink, at - below);
      el.style.marginTop = `${margin.toFixed(3)}px`;
    }
    below = el.getBoundingClientRect().bottom - origin;
  });
  return top;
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
 * The leadings tried, from the initial one down to the tight one, before
 * the type is made smaller (spec 9.10: “先把行距逐步降到 1.2 倍字号”).
 */
const LEADINGS = [LEADING, 1.35, 1.3, 1.25, TIGHT_LEADING];
/**
 * Sets a group (spec 9.10): at the page's coefficient and 1.4 times the
 * type for leading if it fits down to the group's bottom; else with the
 * leading brought down step by step to 1.2; else with the whole group's
 * coefficient lowered together, down to FLOOR of it. What still does not
 * fit is set at the floor and marked as overflowing. Measured in the
 * ruler; loose justified lines are then left-aligned (`looseLines`).
 */
export function fitGroup(
  element: HTMLElement,
  group: TranslatedPageGroup,
  items: readonly SetItem[],
  sizes: readonly number[],
  gaps: readonly number[],
): GroupFit {
  return inRuler(element, () => {
    unbreak(element);
    const fits = (k: number, lead: number) => {
      const top = applyFit(element, group, items, sizes, gaps, k, lead);
      return element.offsetHeight <= group.box[3] - top + SLACK;
    };
    let result: GroupFit | null = null;
    for (const lead of LEADINGS)
      if (fits(COEFFICIENT, lead)) {
        result = { k: COEFFICIENT, lead, overflow: false };
        break;
      }
    if (!result) {
      const floor = COEFFICIENT * FLOOR;
      // A slot between two formulas is often only as tall as the original
      // lines (about 1.1 times their type): the last resort is that leading.
      const lead = fits(floor, TIGHT_LEADING)
        ? TIGHT_LEADING
        : fits(floor, LAST_LEADING)
          ? LAST_LEADING
          : null;
      if (lead === null)
        result = { k: floor, lead: LAST_LEADING, overflow: true };
      else {
        let low = floor,
          high = COEFFICIENT;
        for (let i = 0; i < 7 && high - low > 0.004; i++) {
          const mid = (low + high) / 2;
          if (fits(mid, lead)) low = mid;
          else high = mid;
        }
        result = { k: low, lead, overflow: false };
      }
    }
    applyFit(element, group, items, sizes, gaps, result.k, result.lead);
    looseLines(element);
    return result;
  });
}
/** Writes a fit found before, its loose lines left-aligned again. */
export function refitGroup(
  element: HTMLElement,
  group: TranslatedPageGroup,
  items: readonly SetItem[],
  sizes: readonly number[],
  gaps: readonly number[],
  fit: GroupFit,
) {
  inRuler(element, () => {
    unbreak(element);
    applyFit(element, group, items, sizes, gaps, fit.k, fit.lead);
    looseLines(element);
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
      const lines: { first: Atom; right: number; gaps: number }[] = [];
      let last: DOMRect | null = null;
      for (const atom of atomsOf(block)) {
        const line = lines[lines.length - 1];
        if (!atom.box || !atom.box.width) {
          if (line && atom.gap) line.gaps++;
          continue;
        }
        if (!line || (last && atom.box.left < last.left - 0.5 * em)) {
          lines.push({ first: atom, right: atom.box.right, gaps: 0 });
        } else line.right = Math.max(line.right, atom.box.right);
        if (atom.gap) lines[lines.length - 1]!.gaps++;
        last = atom.box;
      }
      // The line's gaps to open, and where the next line starts.
      const ends = lines.slice(0, -1).flatMap((line, i) => {
        const slack = right - line.right;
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
